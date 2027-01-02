# State storage and portability completeness

## Category Scope

- SQLite and PostgreSQL Operation: Engine selection, Gateway ownership, Storage health
- Database Migration and Upgrade: Database port, Interrupted port recovery, Schema upgrade compatibility, Return to SQLite
- Backup and Disaster Recovery: Coordinated backups, Isolated restore drill, Unknown write outcome

## Surface-Specific Guidance

Exercise both migration directions on supported stores. Include interrupted transfers, version compatibility, an independently restored backup and local-only state. A successful startup alone does not demonstrate recovery.
