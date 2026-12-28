#include <QCoreApplication>
#include <QDBusConnection>
#include <QDBusConnectionInterface>
#include <QDBusContext>
#include <QDBusReply>
#include <QDBusServiceWatcher>
#include <QDir>
#include <QElapsedTimer>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QProcess>
#include <QSaveFile>
#include <QThread>
#include <QTimer>

#include <cstdio>

using Object = QJsonObject;
using Array = QJsonArray;
const QString desktopName = QStringLiteral("ai.openclaw.Desktop");
const QString objectPath = QStringLiteral("/ai/openclaw/Desktop");
const QString interfaceName = QStringLiteral("ai.openclaw.Desktop1");

QString filePath(const QString &name) {
    return QDir(qEnvironmentVariable("FIXTURE_DIR")).filePath(name);
}
Object load(const QString &name) {
    QFile f(filePath(name));
    if (!f.open(QIODevice::ReadOnly)) qFatal("Cannot open fixture input");
    const auto doc = QJsonDocument::fromJson(f.readAll());
    if (!doc.isObject()) qFatal("Invalid fixture input");
    return doc.object();
}
QByteArray json(const Object &o) { return QJsonDocument(o).toJson(QJsonDocument::Compact); }
void record(const QString &name, const QString &method, const QJsonValue &params) {
    QFile f(filePath(name + ".jsonl"));
    const auto line = json({{"method", method}, {"params", params}}) + '\n';
    if (!f.open(QIODevice::WriteOnly | QIODevice::Append) || f.write(line) != line.size())
        qFatal("Cannot record fixture call");
}
double timestamp() {
    QElapsedTimer clock;
    clock.start();
    return clock.msecsSinceReference() / 1000.0;
}
Object response(const QString &method, const Object &params) {
    if (method == "chat.send") return {{"status", "started"}, {"runId", "run-fixture"}};
    if (method == "sessions.create")
        return {{"key", "agent:" + params["agentId"].toString() + ":new-fixture"},
                {"runStarted", true}, {"status", "started"}, {"runId", "run-fixture"}};
    const auto data = load("gateway.json");
    if (method == "agents.list") return data["agents"].toObject();
    if (method != "sessions.list") qFatal("Unexpected fixture method");
    auto rows = data[params["activeOnly"].toBool() ? "active" : "recent"].toArray();
    if (params["includeGlobal"].toBool()) {
        for (const auto &row : data["global"].toArray()) rows.append(row);
    }
    return {{"sessions", rows}, {"hasMore", false}, {"path", "private state path not for presentation"}};
}
int cli(const QStringList &args) {
    auto state = load("desktop.json");
    const auto url = state["cliUrl"].toString();
    Object reply;
    if (args.value(0) == "status") {
        record("status", "status", Array::fromStringList(args.mid(1)));
        if (state.contains("changeAfterStatus")) {
            state["cliUrl"] = state.take("changeAfterStatus");
            QSaveFile destination(filePath("desktop.json"));
            const auto bytes = json(state);
            if (!destination.open(QIODevice::WriteOnly) || destination.write(bytes) != bytes.size() ||
                !destination.commit()) qFatal("Cannot change fixture route");
        }
        reply = {{"gateway", Object{{"url", url}}}};
    } else {
        const auto method = args.value(2);
        const int expectedIndex = args.indexOf("--expect-url");
        const auto expected = expectedIndex < 0 ? QString() : args.value(expectedIndex + 1);
        if (expected != url) {
            record("guard", method, Object{{"expected", expected}, {"actual", url}});
            return 1;
        }
        const auto raw = args.value(args.indexOf("--params") + 1).toUtf8();
        // Qt 6.8 parses document roots. The CLI accepts a single JSON value.
        const auto values = QJsonDocument::fromJson('[' + raw + ']').array();
        if (values.size() != 1) {
            std::fputs("--params must be valid JSON.\n", stderr);
            return 1;
        }
        const auto params = values.first();
        record("cli", method, params);
        if (qEnvironmentVariableIsSet("FIXTURE_SLOW") && method == "agents.list") {
            QSaveFile entered(filePath("snapshot-entered"));
            const auto pid = QByteArray::number(QCoreApplication::applicationPid());
            if (!entered.open(QIODevice::WriteOnly) || entered.write(pid) != pid.size() || !entered.commit())
                return 1;
            QElapsedTimer slow;
            slow.start();
            while (slow.elapsed() < 5000 && QFileInfo::exists(entered.fileName()))
                QThread::msleep(20);
        }
        if (qEnvironmentVariableIsSet("FIXTURE_FAIL") && (method == "chat.send" || method == "sessions.create")) {
            std::fputs("private connection detail must not reach UI\n", stderr);
            return 1;
        }
        reply = response(method, params.toObject());
    }
    std::puts(json(reply).constData());
    return 0;
}

class Desktop : public QObject, protected QDBusContext {
    Q_OBJECT
    Q_CLASSINFO("D-Bus Interface", "ai.openclaw.Desktop1")
    int claims = 0;
    QString dispatch() {
        const auto call = message();
        const auto method = call.member();
        const auto args = call.arguments();
        record("desktop", method, Array::fromVariantList(args));
        const auto state = load("desktop.json");
        const auto route = state["route"].toString();
        if (method == "GetState")
            return QString::fromUtf8(json({{"version", 1}, {"routeId", route}, {"ready", state["ready"]}}));
        if (args.value(0).toString() != route) {
            sendErrorReply(QDBusError::Failed, "Gateway changed");
            return {};
        }
        if (method == "ClaimPresenter" || method == "Activate") {
            if (method == "ClaimPresenter") {
                if (++claims > 1 && qEnvironmentVariableIsSet("FIXTURE_DELAY_CLAIM")) {
                    setDelayedReply(true);
                    record("pending-claim", call.service(), timestamp());
                }
                if (qEnvironmentVariableIsSet("FIXTURE_SLOW_DESKTOP"))
                    record("renewals", call.service(), timestamp());
            }
            return {};
        }
        if (!state["ready"].toBool() || (state["fail"].toBool() && method == "SendPrompt")) {
            sendErrorReply(QDBusError::Failed, "private connection detail must not reach UI");
            return {};
        }
        if (method == "SendPrompt") {
            const auto params = Object{{"agentId", args.value(1).toString()}, {"sessionKey", args.value(2).toString()},
                                       {"message", args.value(3).toString()}, {"idempotencyKey", args.value(4).toString()}};
            return QString::fromUtf8(json(response(params["sessionKey"].toString().isEmpty() ? "sessions.create" : "chat.send", params)));
        }
        const auto reply = QString::fromUtf8(json({{"agents", response("agents.list", {})},
            {"recent", response("sessions.list", {{"includeGlobal", true}})},
            {"active", response("sessions.list", {{"includeGlobal", true}, {"activeOnly", true}})}}));
        if (qEnvironmentVariableIsSet("FIXTURE_SLOW_DESKTOP")) {
            setDelayedReply(true);
            record("slow-snapshot", call.service(), timestamp());
            const auto bus = connection();
            QTimer::singleShot(12000, this, [bus, call, reply] {
                record("snapshot-complete", call.service(), timestamp());
                bus.send(call.createReply(reply));
            });
            return {};
        }
        return reply;
    }
public slots:
    QString GetState() { return dispatch(); }
    void ClaimPresenter(const QString &) { dispatch(); }
    QString Snapshot(const QString &) { return dispatch(); }
    QString SendPrompt(const QString &, const QString &, const QString &, const QString &, const QString &) { return dispatch(); }
    void Activate(const QString &, const QString &, const QString &, const QString &) { dispatch(); }
};

int launch(QCoreApplication &app, const QString &mode, const QString &workerPath) {
    auto bus = QDBusConnection::sessionBus();
    if (!bus.isConnected()) return 1;
    Desktop peer;
    if (mode == "desktop") {
        if (!bus.registerObject(objectPath, &peer, QDBusConnection::ExportAllSlots) ||
            !bus.registerService(desktopName)) return 1;
    } else if (mode == "legacy") {
        if (!bus.registerService("ai.openclaw.linux.SingleInstance")) return 1;
    } else if (mode != "cli") return 1;

    QProcess worker;
    worker.setInputChannelMode(QProcess::ForwardedInputChannel);
    worker.setProcessChannelMode(QProcess::ForwardedChannels);
    QObject::connect(&worker, &QProcess::errorOccurred, &app, [&](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) app.exit(1);
    });
    QObject::connect(&worker, &QProcess::finished, &app, [&](int code, QProcess::ExitStatus status) {
        if (mode == "desktop" && (!bus.isConnected() ||
            bus.interface()->serviceOwner(desktopName).value() != bus.baseService())) {
            app.exit(1);
            return;
        }
        app.exit(status == QProcess::NormalExit ? code : 1);
    });
    QTimer::singleShot(0, &app, [&] { worker.start(workerPath, {}); });
    return app.exec();
}


QString busId(const QDBusConnection &bus) {
    QDBusReply<QString> id = bus.interface()->call("GetId");
    return id.value();
}
int probe(const QDBusConnection &bus) {
    if (!bus.isConnected()) return 1;
    const auto owner = bus.interface()->serviceOwner(desktopName).value();
    if (owner.isEmpty() || busId(bus) != qEnvironmentVariable("FIXTURE_BUS_ID")) return 1;
    const auto call = QDBusMessage::createMethodCall(owner, objectPath, interfaceName, "GetState");
    QDBusReply<QString> state = bus.call(call, QDBus::Block, 2000);
    if (!state.isValid() || !QJsonDocument::fromJson(state.value().toUtf8()).object()["ready"].toBool()) return 1;
    QFile receipt(filePath("probe.json"));
    if (!receipt.open(QIODevice::WriteOnly)) return 1;
    receipt.write(json({{"owner", owner}}));
    return 7;
}
int checkLifetime(QCoreApplication &app, const QString &probePath) {
    const auto bus = QDBusConnection::sessionBus();
    if (!bus.isConnected() || bus.interface()->isServiceRegistered(desktopName).value()) return 1;
    const auto id = busId(bus);
    if (id.isEmpty()) return 1;
    QDBusServiceWatcher watch(desktopName, bus, QDBusServiceWatcher::WatchForOwnerChange);
    QString acquired, released;
    int acquisitions = 0, releases = 0;
    bool done = false;
    QProcess launcher;
    const auto finish = [&] {
        if (done && releases) app.quit();
    };
    QObject::connect(&watch, &QDBusServiceWatcher::serviceOwnerChanged, &app,
                     [&](const QString &, const QString &oldOwner, const QString &newOwner) {
        if (!newOwner.isEmpty()) {
            ++acquisitions;
            acquired = newOwner;
        } else {
            ++releases;
            released = oldOwner;
            finish();
        }
    });
    QObject::connect(&launcher, &QProcess::finished, &app, [&] { done = true; finish(); });
    auto env = QProcessEnvironment::systemEnvironment();
    env.insert("FIXTURE_BUS_ID", id);
    launcher.setProcessEnvironment(env);
    launcher.setProcessChannelMode(QProcess::ForwardedChannels);
    QTimer::singleShot(0, &app, [&] { launcher.start(app.applicationFilePath(), {"desktop", probePath}); });
    QTimer::singleShot(5000, &app, &QCoreApplication::quit);
    app.exec();
    return done && launcher.exitStatus() == QProcess::NormalExit && launcher.exitCode() == 7 &&
           acquisitions == 1 && releases == 1 && acquired == released &&
           acquired == load("probe.json")["owner"].toString() ? 0 : 1;
}

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    if (!QDir::isAbsolutePath(qEnvironmentVariable("FIXTURE_DIR"))) return 1;
    const auto args = app.arguments();
    const auto name = QFileInfo(args[0]).fileName();
    if (name == "openclaw") return cli(args.mid(1));
    if (name == "omarchy-launch-terminal") {
        record("terminal", "launch", Array::fromStringList(args.mid(1)));
        return 0;
    }
    if (name == "fixture-probe") return probe(QDBusConnection::sessionBus());
    if (args.size() == 3 && args[1] == "--check-lifetime") return checkLifetime(app, args[2]);
    if (args.size() == 3) return launch(app, args[1], args[2]);
    return 1;
}

#include "bridge-fixture.moc"
