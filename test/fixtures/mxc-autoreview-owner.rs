use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::null_mut;

type Handle = *mut c_void;

#[link(name = "advapi32")]
extern "system" {
    fn GetNamedSecurityInfoW(
        name: *const u16,
        object: i32,
        flags: u32,
        owner: *mut Handle,
        group: *mut Handle,
        dacl: *mut Handle,
        sacl: *mut Handle,
        descriptor: *mut Handle,
    ) -> u32;
    fn IsValidSid(sid: Handle) -> i32;
    fn IsWellKnownSid(sid: Handle, kind: i32) -> i32;
    fn EqualSid(left: Handle, right: Handle) -> i32;
    fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> i32;
    fn GetTokenInformation(
        token: Handle,
        class: i32,
        data: Handle,
        size: u32,
        needed: *mut u32,
    ) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetCurrentProcess() -> Handle;
    fn CloseHandle(handle: Handle) -> i32;
    fn LocalFree(data: Handle) -> Handle;
    fn CheckTokenMembershipEx(token: Handle, sid: Handle, flags: u32, member: *mut i32) -> i32;
}

pub fn classify(path: &Path) -> &'static str {
    let name: Vec<_> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    let (mut sid, mut descriptor) = (null_mut(), null_mut());
    // Request the same owner + DACL information as Git for Windows. A descriptor
    // denial and a readable descriptor belonging to a different user are distinct.
    unsafe {
        let code = GetNamedSecurityInfoW(
            name.as_ptr(),
            1,
            1 | 4,
            &mut sid,
            null_mut(),
            null_mut(),
            null_mut(),
            &mut descriptor,
        );
        let result = match code {
            0 if !sid.is_null() && IsValidSid(sid) != 0 => classify_sid(sid),
            5 => "descriptor-denied",
            _ => "descriptor-unavailable",
        };
        if !descriptor.is_null() {
            LocalFree(descriptor);
        }
        result
    }
}

unsafe fn classify_sid(sid: Handle) -> &'static str {
    let mut token = null_mut();
    if OpenProcessToken(GetCurrentProcess(), 8, &mut token) == 0 {
        return "token-unavailable";
    }
    // TOKEN_USER begins with SID_AND_ATTRIBUTES. Its SID lives in this aligned
    // buffer. A full Windows SID is at most 68 bytes in addition to the header.
    let mut data = [0usize; 32];
    let mut needed = 0;
    let ok = GetTokenInformation(
        token,
        1,
        data.as_mut_ptr().cast(),
        size_of_val(&data) as u32,
        &mut needed,
    );
    CloseHandle(token);
    if ok == 0 || data[0] == 0 || IsValidSid(data[0] as Handle) == 0 {
        return "token-unavailable";
    }
    if EqualSid(sid, data[0] as Handle) != 0 {
        return "current-user";
    }
    if IsWellKnownSid(sid, 26) != 0 {
        let mut member = 0;
        // Inspect membership of the current effective token, including its
        // AppContainer restrictions. Never acquire or impersonate a linked token.
        return if CheckTokenMembershipEx(null_mut(), sid, 1, &mut member) == 0 {
            "administrators-membership-unavailable"
        } else if member != 0 {
            "administrators-member"
        } else {
            "administrators-nonmember"
        };
    }
    if IsWellKnownSid(sid, 22) != 0 {
        "system"
    } else {
        "other"
    }
}
