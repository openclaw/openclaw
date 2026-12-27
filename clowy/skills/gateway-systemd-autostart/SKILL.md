---
name: gateway-systemd-autostart
description: Bei Gateway-Autostart, systemd-Service oder fehlendem Gateway-Service den OpenClaw-Dienst installieren und verifizieren.
---

# Gateway als systemd-Autostart einrichten

1. Prüfe vor Installations- oder Reparaturschritten zunächst den vorhandenen Dienst und Gateway-Zustand read-only, weil ein aktiver Dienst keinen erneuten Installationsversuch rechtfertigt:

   ```bash
   systemctl --user show openclaw-gateway.service -p LoadState -p UnitFileState -p ActiveState -p Result -p ExecMainStatus -p NRestarts
   loginctl show-user "$USER" -p Linger -p State
   openclaw gateway status
   ```

   Bei gemeldeten Startproblemen lies zusätzlich das Journal für den aktuellen Boot und prüfe `openclaw config validate`; trenne erfolgreiche Gateway-Health von fehlgeschlagenen Session-Wiederaufnahmen und sonstigen Warnungen.

2. Installiere den Gateway-Service nur, wenn die Unit fehlt oder Autostart nicht aktiviert ist, und nutze dafür `openclaw gateway --help` sowie den unterstützten Befehl `openclaw gateway install`, weil vorhandene aktive Units nicht unnötig verändert werden sollen.

3. Verifiziere nach einer Änderung erneut Unit-Status, `loginctl`-Linger und `openclaw gateway status`; melde Autostart, aktuelle Erreichbarkeit und Start-/Session-Warnungen getrennt, weil ein gesunder Gateway nicht belegt, dass alle Sitzungen sauber wiederaufgenommen wurden.

4. Ändere bei read-only Diagnose keine Konfiguration und starte den Dienst nicht neu; nenne die belegten Befunde und offenen Warnungen knapp, auf Deutsch und lösungsorientiert.
