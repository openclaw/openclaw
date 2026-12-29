#include "projection.h"

#include <QCoreApplication>
#include <QCryptographicHash>
#include <QDBusConnection>
#include <QDBusMessage>
#include <QDBusPendingCallWatcher>
#include <QDir>
#include <QEventLoop>
#include <QFileInfo>
#include <QMutex>
#include <QProcess>
#include <QQueue>
#include <QSocketNotifier>
#include <QStandardPaths>
#include <QThread>
#include <QTimer>
#include <QUuid>

#include <atomic>
#include <cerrno>
#include <cstdio>
#include <unistd.h>

using namespace panel;

namespace {
struct Error { QString message; };
int timeoutMs(const QString &key, int fallback) {
    static const auto settings = QJsonDocument::fromJson(qgetenv("OPENCLAW_TIMEOUTS")).object();
    const auto value = settings.value(key).toInt();
    return value > 0 && value <= 2147000000 ? value : fallback;
}
QString sha256(const QByteArray &bytes) {
    return QString::fromLatin1(QCryptographicHash::hash(bytes, QCryptographicHash::Sha256).toHex());
}
Object parseObject(const QByteArray &bytes, const QString &error) {
    const auto doc = QJsonDocument::fromJson(bytes);
    if (!doc.isObject()) throw Error{error};
    return doc.object();
}
void output(const Object &obj) {
    const auto line = QJsonDocument(obj).toJson(QJsonDocument::Compact) + '\n';
    std::fwrite(line.constData(), 1, size_t(line.size()), stdout);
    std::fflush(stdout);
}
QString cliPath() {
    const auto override = qEnvironmentVariable("OPENCLAW_DESKTOP_CLI");
    if (!override.isEmpty()) return override;
    const auto managed = QDir::home().filePath(".openclaw/bin/openclaw");
    return QFileInfo(managed).isFile() ? managed : QStandardPaths::findExecutable("openclaw");
}

struct Route {
    QString id, owner, nativeRoute, cli, url, error;
    bool desktop = false, ready = false, yield = false;
    Object state() const {
        Object state{{"routeId", id}, {"desktop", desktop}, {"ready", ready}, {"yield", yield}};
        if (!desktop || !error.isEmpty()) state["error"] = error;
        return state;
    }
};

class Worker {
public:
    Worker() : bus(QDBusConnection::sessionBus()), input(STDIN_FILENO, QSocketNotifier::Read) {
        if (!bus.isConnected()) throw Error{"Session bus unavailable. Check the desktop session."};
        QObject::connect(&input, &QSocketNotifier::activated, &input, [this] { readInput(); });
        // A slow claim must not hold a completed send/snapshot inside its event
        // loop. Both dispatchers use the same thread-safe D-Bus connection.
        auto *presenter = new QObject;
        presenter->moveToThread(&presenterThread);
        QObject::connect(&presenterThread, &QThread::finished, presenter, &QObject::deleteLater);
        QObject::connect(&presenterThread, &QThread::started, presenter,
                         [this, presenter] { heartbeat(presenter); }, Qt::QueuedConnection);
        presenterThread.start();
    }

    ~Worker() {
        stopping = true;
        presenterThread.quit();
        presenterThread.wait();
    }

private:
    QDBusConnection bus;
    QSocketNotifier input;
    QThread presenterThread;
    QByteArray buffer;
    QQueue<Object> requests;
    QMutex cacheMutex;
    Route cachedCli;
    quint64 cacheGeneration = 0;
    Object previous;
    bool handling = false;
    std::atomic_bool stopping = false;

    void checkOpen() const {
        if (stopping) throw Error{"The panel closed."};
    }

    // Each dispatcher can quit its own pending I/O when the last widget closes.
    QDBusMessage call(const QDBusMessage &message, int timeout) {
        QDBusPendingCallWatcher watcher(bus.asyncCall(message, timeout));
        QEventLoop wait;
        QObject::connect(&watcher, &QDBusPendingCallWatcher::finished, &wait, &QEventLoop::quit);
        checkOpen();
        if (!watcher.isFinished()) wait.exec();
        checkOpen();
        return watcher.reply();
    }

    QString owner(const QString &name) {
        auto message = QDBusMessage::createMethodCall("org.freedesktop.DBus", "/org/freedesktop/DBus",
                                                      "org.freedesktop.DBus", "GetNameOwner");
        message << name;
        const auto reply = call(message, timeoutMs("omarchy.dbus.owner", 2000));
        if (reply.errorName() == "org.freedesktop.DBus.Error.NameHasNoOwner") return {};
        if (reply.type() != QDBusMessage::ReplyMessage || reply.arguments().size() != 1)
            throw Error{"Session bus unavailable. Check the desktop app."};
        return reply.arguments().first().toString();
    }

    Object desktop(const QString &destination, const QString &method, const QStringList &args = {}) {
        auto message = QDBusMessage::createMethodCall(destination, "/ai/openclaw/Desktop", "ai.openclaw.Desktop1", method);
        for (const auto &arg : args) message << arg;
        const auto reply = call(message, timeoutMs("omarchy.dbus.call", 65000));
        if (reply.type() != QDBusMessage::ReplyMessage)
            throw Error{"Desktop request failed. Open the app to check its connection."};
        if (reply.arguments().isEmpty()) return {};
        return parseObject(reply.arguments().first().toString().toUtf8(), "Desktop response was not recognized.");
    }

    Object cliJson(const QString &cli, const QStringList &args, int requestMs) {
        QProcess process;
        process.setStandardInputFile(QProcess::nullDevice());
        process.setStandardErrorFile(QProcess::nullDevice());
        QTimer deadline;
        deadline.setSingleShot(true);
        QEventLoop wait;
        QObject::connect(&process, &QProcess::finished, &wait, &QEventLoop::quit);
        QObject::connect(&process, &QProcess::errorOccurred, &wait, &QEventLoop::quit);
        QObject::connect(&deadline, &QTimer::timeout, &wait, &QEventLoop::quit);
        deadline.start(timeoutMs("omarchy.cli.process", std::max(25000, requestMs + 10000)));
        process.start(cli, args, QIODevice::ReadOnly);
        if (!stopping && process.state() != QProcess::NotRunning) wait.exec();
        if (process.state() != QProcess::NotRunning) {
            process.kill();
            process.waitForFinished(1000);
        }
        checkOpen();
        if (!deadline.isActive() || process.error() == QProcess::FailedToStart)
            throw Error{"Gateway did not respond. Open diagnostics to check the connection."};
        if (process.exitStatus() != QProcess::NormalExit || process.exitCode() != 0)
            throw Error{"Gateway request failed. Update the CLI and check its connection in diagnostics."};
        return parseObject(process.readAllStandardOutput(), "Unrecognized Gateway response. Check the installed OpenClaw version.");
    }

    Route probe(bool refresh = false) {
        Route r;
        r.owner = owner("ai.openclaw.Desktop");
        if (!r.owner.isEmpty()) {
            const auto state = desktop(r.owner, "GetState");
            if (state["version"].toInt() != 1) throw Error{"Update the Omarchy plugin to match the desktop app."};
            if (!state["routeId"].isString() || !state["ready"].isBool()) throw Error{"Desktop response was not recognized."};
            r.desktop = true;
            r.nativeRoute = state["routeId"].toString();
            r.id = r.owner + "/" + r.nativeRoute;
            r.ready = state["ready"].toBool();
            return r;
        }
        r.id = owner("ai.openclaw.linux.SingleInstance");
        if (!r.id.isEmpty()) {
            r.desktop = r.yield = true;
            r.error = "This desktop app uses its own tray. Update it to enable the Omarchy panel.";
            return r;
        }
        r.cli = cliPath();
        quint64 generation;
        {
            QMutexLocker lock(&cacheMutex);
            if (!refresh && !cachedCli.id.isEmpty() && cachedCli.cli == r.cli) return cachedCli;
            generation = ++cacheGeneration;
        }
        r.id = "cli:unavailable:" + sha256(r.cli.toUtf8());
        r.error = "Install OpenClaw from Omarchy Menu → Install → AI → OpenClaw.";
        if (!r.cli.isEmpty()) {
            try {
                const int timeout = timeoutMs("omarchy.gateway.status", 1000);
                const auto status = cliJson(r.cli, {"status", "--json", "--timeout", QString::number(timeout)}, timeout);
                r.url = status["gateway"].toObject()["url"].toString();
                if (!r.url.startsWith("ws://") && !r.url.startsWith("wss://"))
                    throw Error{"Could not identify the CLI Gateway. Update OpenClaw and open diagnostics."};
                r.id = "cli:" + sha256("[" + jsonString(r.cli) + ", " + jsonString(r.url) + "]");
                r.ready = true;
                r.error.clear();
            } catch (const Error &e) { r.error = e.message; }
        }
        // A delayed status reply must not overwrite a fresher destination.
        QMutexLocker lock(&cacheMutex);
        if (generation == cacheGeneration) cachedCli = r;
        return r;
    }

    void heartbeat(QObject *presenter) {
        Object state;
        try {
            const auto route = probe();
            if (!route.owner.isEmpty()) desktop(route.owner, "ClaimPresenter", {route.nativeRoute});
            state = route.state();
        } catch (const Error &e) {
            state = {{"routeId", ""}, {"desktop", true}, {"ready", false}, {"yield", true}, {"error", e.message}};
        }
        if (!stopping && state != previous) {
            previous = state;
            state["op"] = "state";
            QMetaObject::invokeMethod(&input, [state] { output(state); }, Qt::QueuedConnection);
        }
        if (!stopping) QTimer::singleShot(3000, presenter, [this, presenter] { heartbeat(presenter); });
    }

    Route target(const Object &request, bool refresh = false) {
        const auto r = probe(refresh);
        if (r.yield || request["routeId"].toString().isEmpty() || request["routeId"].toString() != r.id)
            throw Error{"Gateway changed. Review the destination before trying again."};
        return r;
    }

    Object rpc(const Route &route, const QString &method, const Object &params) {
        const int timeout = timeoutMs("omarchy.gateway.request", 15000);
        return cliJson(route.cli, {"gateway", "call", method, "--json", "--timeout", QString::number(timeout),
                                   "--expect-url", route.url, "--params",
                                   QString::fromUtf8(QJsonDocument(params).toJson(QJsonDocument::Compact))}, timeout);
    }

    Object snapshot(const Route &route) {
        if (!route.owner.isEmpty()) {
            const auto raw = desktop(route.owner, "Snapshot", {route.nativeRoute});
            for (const auto name : {"agents", "recent", "active"})
                if (!raw[name].isObject()) throw Error{"Desktop response was not recognized."};
            return project(raw["agents"].toObject(), raw["recent"].toObject(), raw["active"].toObject());
        }
        Object params{{"limit", 40}, {"includeDerivedTitles", true}, {"includeLastMessage", true}, {"includeGlobal", true}};
        const auto roster = rpc(route, "agents.list", {});
        const auto recent = rpc(route, "sessions.list", params);
        params["activeOnly"] = true;
        return project(roster, recent, rpc(route, "sessions.list", params));
    }

    Object send(const Route &route, const Object &request) {
        const auto agent = request["agentId"].toString(), message = request["message"].toString();
        QString key = request["sessionKey"].toString();
        if (agent.isEmpty() || (request.contains("sessionKey") && !request["sessionKey"].isString()))
            throw Error{"Select an agent and a destination first."};
        if (message.trimmed().isEmpty() || limited(message, 8000) != message)
            throw Error{"Enter a prompt of 1–8,000 characters."};
        const auto id = QUuid::createUuid().toString(QUuid::WithoutBraces);
        Object result{{"ok", false}, {"uncertain", true}, {"requestId", id}};
        try {
            // Fence the destination again immediately before a write. A lost
            // acknowledgement must never cause a second send or a CLI fallback.
            target(request);
            Object reply;
            const bool create = key.isEmpty();
            if (!route.owner.isEmpty()) {
                reply = desktop(route.owner, "SendPrompt", {route.nativeRoute, agent, key, message, id});
            } else {
                Object params{{"message", message}, {"idempotencyKey", id}};
                if (create || key == "global") params["agentId"] = agent;
                if (!create) { params["sessionKey"] = key; params["deliver"] = false; }
                reply = rpc(route, create ? "sessions.create" : "chat.send", params);
            }
            if (create) key = limited(reply["key"], 2048);
            if (create && (truthy(reply["runError"]) || !reply["runStarted"].toBool()))
                result["error"] = "Session created, but prompt acceptance was not confirmed. Open the session before sending again.";
            else if (!truthy(reply["runId"]) || !QStringList{"started", "accepted", "queued", "ok"}.contains(reply["status"].toString()))
                result["error"] = "Acceptance was not confirmed. Check the session before sending again.";
            else {
                result.remove("uncertain");
                result["ok"] = true;
                result["runId"] = reply["runId"];
            }
        } catch (const Error &e) {
            result["error"] = e.message + " Acceptance is unknown; check the session before sending again.";
        }
        result["sessionKey"] = key;
        if (!key.isEmpty()) result["sessionId"] = sessionId(agent, key);
        return result;
    }

    Object activate(const Route &route, const Object &request) {
        const auto action = request["action"].toString(), agent = request["agentId"].toString();
        auto key = request["sessionKey"].toString();
        if (!route.owner.isEmpty()) {
            if (action == "diagnostics") throw Error{"Open the desktop app to inspect its selected Gateway connection."};
            desktop(route.owner, "Activate", {route.nativeRoute, action, key, agent});
        } else {
            if (route.cli.isEmpty()) throw Error{"Install OpenClaw first."};
            QStringList args{route.cli};
            if (action == "dashboard") args << "dashboard";
            else if (action == "diagnostics") args << "gateway" << "status";
            else if (action == "session" && !key.isEmpty()) {
                if (key == "global") {
                    if (agent.isEmpty() || agent.contains(':')) throw Error{"Select the session’s agent first."};
                    key = "agent:" + agent + ":global";
                }
                args << "tui" << "--session" << key;
            } else throw Error{"This action needs the OpenClaw desktop app."};
            QProcess terminal;
            terminal.setProgram("omarchy-launch-terminal");
            terminal.setArguments(args);
            terminal.setStandardInputFile(QProcess::nullDevice());
            terminal.setStandardOutputFile(QProcess::nullDevice());
            terminal.setStandardErrorFile(QProcess::nullDevice());
            if (!terminal.startDetached()) throw Error{"Could not open the diagnostics or session terminal."};
        }
        return {{"ok", true}};
    }

    void handle(const Object &request) {
        Object result;
        const auto op = request["op"].toString();
        try {
            const auto route = target(request, true);
            if (!route.desktop && !route.ready && op != "activate") throw Error{route.error};
            if (op == "snapshot") {
                result = snapshot(route);
                target(request);
            } else if (op == "send") result = send(route, request);
            else if (op == "activate") result = activate(route, request);
            else throw Error{"Unknown widget action."};
        } catch (const Error &e) { result = {{"ok", false}, {"uncertain", false}, {"error", e.message}}; }
        if (!stopping) {
            result["id"] = request.value("id").isUndefined() ? QJsonValue::Null : request["id"];
            result["op"] = request.value("op").isUndefined() ? QJsonValue::Null : request["op"];
            result["routeId"] = request["routeId"].toString();
            output(result);
        }
    }

    void schedule() {
        // A read can enqueue more requests while the previous one awaits I/O.
        if (handling || stopping || requests.isEmpty()) return;
        handling = true;
        QTimer::singleShot(0, &input, [this] {
            if (!stopping) handle(requests.dequeue());
            handling = false;
            schedule();
        });
    }

    void readInput() {
        char chunk[8192];
        const auto n = ::read(STDIN_FILENO, chunk, sizeof(chunk));
        if (n < 0 && (errno == EINTR || errno == EAGAIN)) return;
        if (n <= 0) {
            stopping = true;
            input.setEnabled(false);
            QCoreApplication::exit();
            return;
        }
        buffer.append(chunk, n);
        qsizetype end;
        while ((end = buffer.indexOf('\n')) >= 0) {
            const auto doc = QJsonDocument::fromJson(buffer.left(end));
            buffer.remove(0, end + 1);
            if (doc.isObject()) requests.enqueue(doc.object());
            else output({{"ok", false}, {"error", "Invalid widget request."}});
        }
        schedule();
    }
};
}

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    try {
        Worker worker;
        return app.exec();
    } catch (const Error &error) {
        output({{"op", "state"}, {"ready", false}, {"yield", false}, {"routeId", ""}, {"error", error.message}});
        return 1;
    }
}
