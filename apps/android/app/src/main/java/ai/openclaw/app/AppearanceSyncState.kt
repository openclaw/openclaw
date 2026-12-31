package ai.openclaw.app

/** What this phone still owes each Gateway profile, and who set the current theme last. */
internal data class AppearanceSyncRecord(
  val pendingByGateway: Map<String, List<PendingAppearancePreference>> = emptyMap(),
  val localOnly: Set<String> = emptySet(),
  val fromGateway: Boolean = false,
)

/** How the theme on this phone relates to the one other devices get from the active Gateway. */
internal data class AppearanceSyncState(
  val connected: Boolean = false,
  val pending: Boolean = false,
  /** Preference keys this phone keeps for itself. */
  val localOnly: Set<String> = emptySet(),
  val fromGateway: Boolean = false,
  /** Values other devices still use where they differ from this phone, by preference key. Null when unknown. */
  val shared: Map<String, String?>? = emptyMap(),
)

internal fun appearanceSyncState(
  record: AppearanceSyncRecord,
  gatewayStableId: String?,
  connected: Boolean,
): AppearanceSyncState {
  val pending = gatewayStableId?.let(record.pendingByGateway::get).orEmpty()
  return AppearanceSyncState(
    connected = connected,
    pending = pending.isNotEmpty(),
    localOnly = record.localOnly,
    fromGateway = record.fromGateway,
    shared = if (record.localOnly.isNotEmpty() || pending.any { !it.previousKnown }) null else pending.associate { it.key to it.previous },
  )
}
