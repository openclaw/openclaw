/* Disposable Darwin libproc bridge. SDK headers supply every kernel layout and
 * flavor. No control port, debugger, privilege change, stacks or VM reads. */
#include <errno.h>
#include <libproc.h>
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <dlfcn.h>
#include <mach/mach.h>
#include <stdint.h>
#include <string.h>
#include <sys/proc_info.h>
#include <unistd.h>

struct observation { uint64_t id, user, system; int state; };
struct identity { uint64_t sec, usec; int ppid; char name[64], comm[64]; };

int identity(int pid, struct identity *out) {
    struct proc_bsdinfo b = {0};
    errno = 0;
    if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &b, sizeof b) != (int)sizeof b)
        return -(errno ? errno : EIO);
    out->sec = b.pbi_start_tvsec; out->usec = b.pbi_start_tvusec;
    out->ppid = b.pbi_ppid;
    memcpy(out->name, b.pbi_name, sizeof b.pbi_name);
    memcpy(out->comm, b.pbi_comm, sizeof b.pbi_comm);
    return 0;
}

/* An executable called simply GPU, Graphics or SimulatorTrampoline is not
 * by itself a WebKit identity. Read only this candidate's signing identifier. */
int signing_id(int pid, char *out, int cap) {
    CFNumberRef n = CFNumberCreate(NULL, kCFNumberIntType, &pid);
    if (!n) return 0;
    const void *key = kSecGuestAttributePid, *val = n;
    CFDictionaryRef attrs = CFDictionaryCreate(NULL, &key, &val, 1, &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
    SecCodeRef code = NULL;
    SecStaticCodeRef executable = NULL;
    CFDictionaryRef info = NULL;
    int ok = 0;
    if (attrs && SecCodeCopyGuestWithAttributes(NULL, attrs, kSecCSDefaultFlags, &code) == errSecSuccess &&
        SecCodeCopyStaticCode(code, kSecCSDefaultFlags, &executable) == errSecSuccess &&
        SecCodeCopySigningInformation(executable, kSecCSDefaultFlags, &info) == errSecSuccess && info) {
        CFStringRef id = (CFStringRef)CFDictionaryGetValue(info, kSecCodeInfoIdentifier);
        if (id && CFGetTypeID(id) == CFStringGetTypeID()) ok = CFStringGetCString(id, out, cap, kCFStringEncodingUTF8);
    }
    if (info) CFRelease(info);
    if (executable) CFRelease(executable);
    if (code) CFRelease(code);
    if (attrs) CFRelease(attrs);
    CFRelease(n);
    return ok;
}

/* The public SDK may not offer PROC_PIDLISTTHREADIDS. An inspect-only port
 * gives real 64-bit thread IDs without requesting control, task_for_pid,
 * ptrace, or privileges. Denial falls back to ordinary libproc. */
int inspect_open(int pid, mach_port_t *port) {
    typedef kern_return_t (*open_fn)(mach_port_name_t, int, mach_port_name_t *);
    open_fn fn = (open_fn)dlsym(RTLD_DEFAULT, "task_inspect_for_pid");
    return fn ? fn(mach_task_self(), pid, port) : KERN_NOT_SUPPORTED;
}
void inspect_close(mach_port_t port) { mach_port_deallocate(mach_task_self(), port); }

int observe_inspect(mach_port_t port, struct observation *out, int cap, int *gaps) {
    thread_act_array_t list = NULL;
    mach_msg_type_number_t count = 0;
    kern_return_t k = task_threads(port, &list, &count);
    if (k != KERN_SUCCESS) return -k;
    gaps[2] = count > (mach_msg_type_number_t)cap;
    int got = 0;
    for (mach_msg_type_number_t i = 0; i < count; ++i) {
        if (i < (mach_msg_type_number_t)cap) {
            thread_identifier_info_data_t id;
            thread_basic_info_data_t b;
            mach_msg_type_number_t n = THREAD_IDENTIFIER_INFO_COUNT;
            k = thread_info(list[i], THREAD_IDENTIFIER_INFO, (thread_info_t)&id, &n);
            if (k == KERN_SUCCESS) {
                n = THREAD_BASIC_INFO_COUNT;
                k = thread_info(list[i], THREAD_BASIC_INFO, (thread_info_t)&b, &n);
            }
            if (k != KERN_SUCCESS) { if (!gaps[0]++) gaps[1] = k; }
            else {
                uint64_t user = (uint64_t)b.user_time.seconds * 1000000 + b.user_time.microseconds;
                uint64_t system = (uint64_t)b.system_time.seconds * 1000000 + b.system_time.microseconds;
                out[got++] = (struct observation){id.thread_id, user, system, b.run_state};
            }
        }
        mach_port_deallocate(mach_task_self(), list[i]);
    }
    if (list) vm_deallocate(mach_task_self(), (vm_address_t)list, count * sizeof(*list));
    return got;
}

int thread_ids_supported(void) {
#if defined(PROC_PIDLISTTHREADIDS) && defined(PROC_PIDTHREADID64INFO)
    return 1;
#else
    return 0;
#endif
}

/* Stable tid from a verified sample tree, even when an inspect port cannot
 * be obtained. Not an enumeration: coverage is explicitly sample-known only. */
int known_thread(int pid, uint64_t tid, struct observation *row) {
#ifdef PROC_PIDTHREADID64INFO
    struct proc_threadinfo t = {0};
    errno = 0;
    if (proc_pidinfo(pid, PROC_PIDTHREADID64INFO, tid, &t, sizeof t) != (int)sizeof t) return -(errno ? errno : EIO);
    *row = (struct observation){tid, t.pth_user_time, t.pth_system_time, t.pth_run_state};
    return 0;
#else
    return -ENOTSUP;
#endif
}

/* Return records, or -errno. gaps[0..2]: failed thread reads, first errno,
 * truncated list. In legacy mode, ids are pthread handles (private to Python;
 * replaced with process-local serial numbers, NEVER serialized). */
int observe(int pid, int stable_ids, struct observation *out, int cap, int *gaps) {
    uint64_t ids[257];
    if (cap <= 0 || cap > 256) return -EINVAL;
    int list = PROC_PIDLISTTHREADS, info = PROC_PIDTHREADINFO;
#if defined(PROC_PIDLISTTHREADIDS) && defined(PROC_PIDTHREADID64INFO)
    if (stable_ids) { list = PROC_PIDLISTTHREADIDS; info = PROC_PIDTHREADID64INFO; }
#else
    if (stable_ids) return -ENOTSUP;
#endif
    errno = 0;
    int n = proc_pidinfo(pid, list, 0, ids, (cap + 1) * (int)sizeof *ids);
    if (n <= 0) return -(errno ? errno : EIO);
    if (n % (int)sizeof *ids) return -EIO;
    n /= (int)sizeof *ids;
    gaps[2] = n > cap;
    int got = 0;
    for (int i = 0; i < n && i < cap; i++) {
        struct proc_threadinfo t = {0};
        errno = 0;
        if (proc_pidinfo(pid, info, ids[i], &t, sizeof t) != (int)sizeof t) {
            if (!gaps[0]++) gaps[1] = errno ? errno : EIO;
            continue;
        }
        out[got++] = (struct observation){ids[i], t.pth_user_time, t.pth_system_time, t.pth_run_state};
    }
    return got;
}
