#pragma once

#include <QDateTime>
#include <QHash>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStringList>

#include <algorithm>
#include <tuple>

namespace panel {
using Object = QJsonObject;
using Array = QJsonArray;

// Route and session IDs are opaque to QML but survive a worker restart. Preserve
// the original JSON encoding, including its ASCII escapes for non-ASCII paths.
inline QByteArray jsonString(const QString &value) {
    QByteArray json = QJsonDocument(Array{value}).toJson(QJsonDocument::Compact);
    const QString quoted = QString::fromUtf8(json.mid(1, json.size() - 2));
    QByteArray ascii;
    for (const QChar unit : quoted) {
        if (unit.unicode() < 127) ascii += char(unit.unicode());
        else ascii += "\\u" + QByteArray::number(unit.unicode(), 16).rightJustified(4, '0');
    }
    return ascii;
}

inline QString sessionId(const QString &agent, const QString &key) {
    return QString::fromLatin1("[" + jsonString(agent) + "," + jsonString(key) + "]");
}

inline QString limited(const QJsonValue &value, qsizetype count) {
    const auto text = value.toString();
    qsizetype end = 0;
    while (count-- > 0 && end < text.size()) {
        if (text.at(end++).isHighSurrogate() && end < text.size() && text.at(end).isLowSurrogate()) ++end;
    }
    return text.left(end);
}

inline bool truthy(const QJsonValue &value) {
    if (value.isString()) return !value.toString().isEmpty();
    if (value.isObject()) return !value.toObject().isEmpty();
    if (value.isArray()) return !value.toArray().isEmpty();
    if (value.isDouble()) return value.toDouble() != 0;
    return value.toBool();
}

inline Object session(const Object &row) {
    const auto key = row["key"].toString();
    QString agent = limited(row["agentId"], 128);
    if (agent.isEmpty() && key.startsWith("agent:")) agent = key.section(':', 1, 1);
    const auto digest = row["observerDigest"].toObject();
    const QString health = digest["health"].toString();
    QString status = row["hasActiveRun"].toBool() ? QStringLiteral("running") : row["status"].toString();
    static const QStringList statuses{"queued", "running", "done", "failed", "killed", "timeout"};
    if (!statuses.contains(status)) status = "idle";
    QString title;
    for (const auto field : {"label", "displayName", "derivedTitle", "key"}) {
        title = limited(row[field], 240);
        if (!title.isEmpty()) break;
    }
    const bool waiting = health == "waiting-on-user";
    const bool unread = row["unread"].toBool();
    const bool attention = unread || status == "failed" || status == "timeout" || waiting
        || health == "stuck" || health == "failed" || truthy(row["agentStatus"].toObject()["attention"]);
    return {{"id", sessionId(agent, key)}, {"key", key}, {"agentId", agent}, {"title", title},
            {"preview", limited(row["lastMessagePreview"], 360)}, {"activity", limited(digest["headline"], 240)},
            {"status", status}, {"unread", unread}, {"attention", attention}, {"waiting", waiting},
            {"model", limited(row["model"], 120)}, {"channel", limited(row["channel"], 80)},
            {"updatedAt", row["updatedAt"].toDouble()}, {"totalTokens", row["totalTokens"].toDouble()}};
}

inline Object project(const Object &roster, const Object &recent, const Object &active) {
    Array agents;
    const auto rows = roster["agents"].toArray();
    for (qsizetype i = 0; i < rows.size() && i < 100; ++i) {
        const auto agent = rows.at(i).toObject();
        if (agent["id"].toString().isEmpty()) continue;
        auto name = agent["name"];
        if (!truthy(name)) name = agent["identity"].toObject()["name"];
        if (!truthy(name)) name = agent["id"];
        const auto model = agent["model"];
        agents.append(Object{{"id", limited(agent["id"], 128)}, {"name", limited(name, 100)},
                             {"model", limited(model.isObject() ? model.toObject()["primary"] : model, 120)}});
    }
    // Keep first-seen order on ties; the active page can update the same row.
    QList<Object> sessions;
    QHash<QString, qsizetype> indexes;
    for (const auto &page : {recent, active}) {
        for (const auto &value : page["sessions"].toArray()) {
            const auto row = value.toObject();
            if (!row["key"].isString()) continue;
            auto item = session(row);
            const auto id = item["id"].toString();
            if (!indexes.contains(id)) {
                indexes.insert(id, sessions.size());
                sessions.append(item);
            } else sessions[indexes.value(id)] = item;
        }
    }
    auto rank = [](const Object &row) {
        const auto status = row["status"].toString();
        return std::make_tuple(!row["attention"].toBool(), status != "running" && status != "queued",
                               -row["updatedAt"].toDouble());
    };
    std::stable_sort(sessions.begin(), sessions.end(), [&](const auto &a, const auto &b) { return rank(a) < rank(b); });
    Array projected;
    for (const auto &row : sessions) projected.append(row);
    return {{"ok", true}, {"agents", agents}, {"sessions", projected},
            {"defaultAgent", limited(roster["defaultId"], 128)}, {"selectionRequired", roster["selectionRequired"].toBool()},
            {"hasMore", truthy(recent["hasMore"]) || truthy(active["hasMore"])},
            {"checkedAt", QDateTime::currentMSecsSinceEpoch()}};
}
} // namespace panel
