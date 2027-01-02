package ai.openclaw.app.ui

import ai.openclaw.app.GatewayWorkspaceEntry
import ai.openclaw.app.GatewayWorkspaceFile
import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.resolveAgentIdFromMainSessionKey
import ai.openclaw.app.ui.chat.rememberBase64ImageState
import ai.openclaw.app.ui.design.ClawFooter
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import ai.openclaw.app.ui.design.TABULAR_TEXT_FEATURES
import android.content.Context
import android.content.Intent
import android.text.format.DateUtils
import android.text.format.Formatter
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.FileProvider
import kotlinx.coroutines.CancellationException
import java.io.File
import java.util.UUID

/**
 * Read-only workspace browser for the active agent, backed by the
 * `agents.workspace.list` / `agents.workspace.get` gateway RPCs.
 */
@Composable
internal fun WorkspaceFilesScreen(
  viewModel: MainViewModel,
  onBack: () -> Unit,
  onConnectionSettings: () -> Unit,
) {
  val mainSessionKey by viewModel.mainSessionKey.collectAsState()
  val gatewayDefaultAgentId by viewModel.gatewayDefaultAgentId.collectAsState()
  val agents by viewModel.gatewayAgents.collectAsState()
  val agentId = resolveAgentIdFromMainSessionKey(mainSessionKey) ?: gatewayDefaultAgentId ?: "main"

  // Runtime routing derives the active agent from these two facts. Re-key the
  // local browser with the same facts so paths from one agent never cross over.
  key(mainSessionKey, gatewayDefaultAgentId) {
    var pathStack by rememberSaveable { mutableStateOf(listOf("")) }
    var previewPath by rememberSaveable { mutableStateOf<String?>(null) }
    // Open folders keep their rows and scroll position while a file or a subfolder is on screen.
    val folders = remember { mutableMapOf<String, WorkspaceFolderState>() }

    fun closeFolder() {
      folders.remove(pathStack.last())
      pathStack = pathStack.dropLast(1)
      folders[pathStack.last()]?.stale = true
    }

    BackHandler(enabled = previewPath != null || pathStack.size > 1) {
      if (previewPath != null) previewPath = null else closeFolder()
    }

    val openPreview = previewPath
    val readsAsText = openPreview?.let { workspaceFileIcon(it) == R.drawable.ic_symbol_description } == true
    if (openPreview == null || readsAsText) {
      WorkspaceDirectoryScreen(
        viewModel = viewModel,
        state = folders.getOrPut(pathStack.last()) { WorkspaceFolderState() },
        agentName = agents.firstOrNull { it.id == agentId }?.name?.takeIf(String::isNotBlank) ?: agentId,
        path = pathStack.last(),
        onBack = { if (pathStack.size > 1) closeFolder() else onBack() },
        onConnectionSettings = onConnectionSettings,
        onOpenDirectory = { path -> pathStack = pathStack + path },
        onOpenFile = { path -> previewPath = path },
      )
    }
    if (openPreview != null) {
      WorkspaceFilePreview(viewModel = viewModel, path = openPreview, inSheet = readsAsText, onBack = { previewPath = null })
    }
  }
}

private class WorkspaceFolderState {
  val listState = LazyListState()
  var entries by mutableStateOf<List<GatewayWorkspaceEntry>>(emptyList())
  var totalEntries by mutableIntStateOf(0)
  var loaded by mutableStateOf(false)
  var loading by mutableStateOf(false)
  var failure by mutableStateOf<DirectoryFailure?>(null)

  // Stays set after a failure, so Retry and a reconnect both ask only for the page that is missing.
  var appending by mutableStateOf(false)
  var stale by mutableStateOf(true)

  fun request(append: Boolean) {
    if (loading) return
    appending = append
    stale = true
  }
}

@Composable
private fun WorkspaceDirectoryScreen(
  viewModel: MainViewModel,
  state: WorkspaceFolderState,
  agentName: String,
  path: String,
  onBack: () -> Unit,
  onConnectionSettings: () -> Unit,
  onOpenDirectory: (String) -> Unit,
  onOpenFile: (String) -> Unit,
) {
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val isConnected = connection.isConnected
  val reconnecting = connection.isConnecting
  val entries = state.entries

  LaunchedEffect(state, isConnected, state.stale) {
    if (!isConnected) {
      state.loading = false
      state.stale = true
      return@LaunchedEffect
    }
    if (!state.stale) return@LaunchedEffect
    state.loading = true
    try {
      val appending = state.appending
      // A refresh reads back as many rows as are on screen, so later pages do not vanish.
      val wanted = if (appending) state.entries.size + 1 else state.entries.size
      var fresh = if (appending) state.entries else emptyList()
      do {
        val page = viewModel.listWorkspaceFiles(path = path.ifEmpty { null }, offset = fresh.size.takeIf { it > 0 })
        fresh = (fresh + page.entries).distinctBy { it.path }
        state.totalEntries = page.totalEntries
      } while (page.entries.isNotEmpty() && fresh.size < minOf(wanted, page.totalEntries))
      state.entries = fresh
      state.loaded = true
      state.appending = false
      state.failure = null
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      state.failure = if (state.appending) DirectoryFailure.Page else DirectoryFailure.Folder
    }
    state.loading = false
    state.stale = false
  }

  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(modifier = Modifier.fillMaxSize()) {
      ClawTopBar(
        title = if (path.isEmpty()) nativeString("Files") else path.substringAfterLast('/'),
        onNavigate = onBack,
        titleMaxLines = Int.MAX_VALUE,
      ) {
        if (state.loading && state.loaded) {
          Box(modifier = Modifier.size(ClawTheme.spacing.touchTarget), contentAlignment = Alignment.Center) {
            ClawSpinner(contentDescription = nativeString("Refreshing folder"))
          }
        } else if (isConnected && state.loaded) {
          ClawPlainIconButton(
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_refresh),
            contentDescription = nativeString("Refresh folder"),
            onClick = { state.request(append = false) },
          )
        }
      }
      BoxWithConstraints(modifier = Modifier.weight(1f)) {
        val gutter = maxOf(ClawTheme.spacing.pageGutter, (maxWidth - MAX_DIRECTORY_WIDTH) / 2)
        val compact = maxWidth < 360.dp
        if (state.loaded && entries.isNotEmpty()) {
          val (folders, files) = entries.partition(GatewayWorkspaceEntry::isDirectory)
          LazyColumn(modifier = Modifier.fillMaxSize(), state = state.listState, contentPadding = PaddingValues(start = gutter, end = gutter, bottom = 12.dp)) {
            item(contentType = "path") { WorkspacePath(agentName, path) }
            if (!isConnected || state.failure == DirectoryFailure.Folder) {
              item(contentType = "status") {
                val modifier = Modifier.padding(start = 8.dp, top = 12.dp, end = 8.dp, bottom = 4.dp)
                when {
                  reconnecting -> ClawStatusStrip(nativeString("Reconnecting"), modifier)
                  !isConnected -> WorkspaceStatus(nativeString("Offline"), R.drawable.ic_symbol_cloud_off, ClawStatus.Neutral, modifier, viewModel::refreshGatewayConnection)
                  else -> WorkspaceStatus(nativeString("Couldn’t load this folder"), R.drawable.ic_symbol_error, ClawStatus.Danger, modifier) { state.request(append = false) }
                }
              }
            }
            workspaceSection(nativeString("Folders"), folders, enabled = isConnected, compact = compact) { onOpenDirectory(it.path) }
            workspaceSection(nativeString("Files"), files, enabled = isConnected, compact = compact) { onOpenFile(it.path) }
            if (entries.size < state.totalEntries) {
              item(contentType = "more") {
                if (state.failure == DirectoryFailure.Page && isConnected) {
                  val missing = state.totalEntries - entries.size
                  WorkspaceStatus(
                    text = if (missing == 1) nativeString("Couldn’t load the last item") else nativeString("Couldn’t load the last \$missing items", missing),
                    icon = R.drawable.ic_symbol_error,
                    status = ClawStatus.Danger,
                    modifier = Modifier.padding(start = 8.dp, top = 10.dp, end = 12.dp, bottom = 4.dp),
                    onRetry = { state.request(append = true) },
                  )
                } else {
                  WorkspaceLoadMore(loaded = entries.size, total = state.totalEntries, enabled = isConnected && !state.loading) { state.request(append = true) }
                }
              }
            }
          }
        } else {
          Column(modifier = Modifier.fillMaxSize().padding(horizontal = gutter)) {
            WorkspacePath(agentName, path)
            Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.Center) {
              when {
                reconnecting -> {
                  WorkspacePending(gatewayName?.let { nativeString("Reconnecting to \$name", it) } ?: nativeString("Reconnecting"))
                }

                !isConnected -> {
                  WorkspaceMessage(
                    title = gatewayName?.let { nativeString("\$name is offline", it) } ?: nativeString("Gateway is offline"),
                    icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
                    detail = nativeString("Connect to the Gateway to continue."),
                  ) {
                    ClawSecondaryButton(nativeString("Connection settings"), onConnectionSettings)
                  }
                }

                state.loaded -> {
                  WorkspaceMessage(title = nativeString("Empty folder"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_folder_open), iconSize = 38.dp)
                }

                state.failure != null && !state.loading -> {
                  WorkspaceMessage(
                    title = nativeString("Couldn’t load this folder"),
                    icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
                    iconSize = 38.dp,
                    iconTint = ClawTheme.colors.danger,
                  ) {
                    ClawSecondaryButton(nativeString("Try again"), onClick = { state.request(append = false) })
                  }
                }

                else -> {
                  ClawSpinner(contentDescription = nativeString("Loading this folder"))
                }
              }
            }
          }
        }
      }
    }
  }
}

private enum class DirectoryFailure { Folder, Page }

private val MAX_DIRECTORY_WIDTH = 760.dp
private const val LARGE_FONT_SCALE = 1.6f

/** Names the agent that owns the files and the folders above the one in the title. */
@Composable
private fun WorkspacePath(
  agentName: String,
  path: String,
) {
  val parents = if (path.isEmpty()) emptyList() else listOf(nativeString("Files")) + path.split('/').dropLast(1)
  Text(
    text = (listOf(agentName) + parents).joinToString(" / "),
    modifier = Modifier.padding(start = if (LocalDensity.current.fontScale >= LARGE_FONT_SCALE) 12.dp else 60.dp, end = 12.dp),
    style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
    color = ClawTheme.colors.textMuted,
  )
}

@Composable
private fun WorkspaceStatus(
  text: String,
  @DrawableRes icon: Int,
  status: ClawStatus,
  modifier: Modifier,
  onRetry: () -> Unit,
) {
  ClawStatusStrip(text, modifier, ImageVector.vectorResource(icon), status, actionLabel = nativeString("Retry"), onAction = onRetry)
}

@Composable
private fun WorkspaceLoadMore(
  loaded: Int,
  total: Int,
  enabled: Boolean,
  onClick: () -> Unit,
) {
  Row(
    modifier = Modifier.fillMaxWidth().padding(top = 6.dp, end = 12.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.SpaceBetween,
  ) {
    ClawTextButton(nativeString("Load more"), onClick, enabled = enabled)
    Text(
      text = nativeString("\$loaded of \$total items", loaded, total),
      style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
      color = ClawTheme.colors.textMuted,
    )
  }
}

private fun LazyListScope.workspaceSection(
  title: String,
  entries: List<GatewayWorkspaceEntry>,
  enabled: Boolean,
  compact: Boolean,
  onOpen: (GatewayWorkspaceEntry) -> Unit,
) {
  if (entries.isEmpty()) return
  item(contentType = "section") {
    ClawSectionLabel(title, Modifier.padding(start = 12.dp, top = 18.dp, end = 12.dp, bottom = 3.dp))
  }
  items(entries, key = GatewayWorkspaceEntry::path, contentType = { "entry" }) { entry ->
    WorkspaceEntryRow(entry = entry, enabled = enabled, compact = compact, onClick = { onOpen(entry) })
  }
}

@Composable
private fun WorkspaceEntryRow(
  entry: GatewayWorkspaceEntry,
  enabled: Boolean,
  compact: Boolean,
  onClick: () -> Unit,
) {
  val context = LocalContext.current
  val entryKind = if (entry.isDirectory) nativeString("Folder") else nativeString("File")
  val date = entry.updatedAtMs?.let { DateUtils.formatDateTime(context, it, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_ABBREV_MONTH) }
  val stackDate = LocalDensity.current.fontScale >= LARGE_FONT_SCALE
  val detail =
    if (entry.isDirectory) {
      date.takeIf { stackDate }
    } else {
      listOfNotNull(
        entry.size?.let { Formatter.formatShortFileSize(context, it) },
        date,
        nativeString("No preview").takeIf { workspaceFileIcon(entry.name) == R.drawable.ic_symbol_folder_zip },
      ).takeIf { it.isNotEmpty() }?.joinToString(" · ")
    }
  Row(
    modifier =
      Modifier
        .fillMaxWidth()
        .alpha(if (enabled) 1f else 0.5f)
        .clip(RoundedCornerShape(ClawTheme.radii.card))
        .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
        .semantics { stateDescription = entryKind }
        .heightIn(min = ClawTheme.spacing.row)
        .padding(horizontal = if (compact) 10.dp else 12.dp, vertical = 10.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(if (compact) 10.dp else 14.dp),
  ) {
    Box(modifier = Modifier.size(width = 32.dp, height = 36.dp), contentAlignment = Alignment.Center) {
      if (entry.isDirectory) {
        Box(Modifier.requiredSize(36.dp).background(ClawTheme.colors.userMessageSurface, RoundedCornerShape(12.dp)))
      }
      Icon(
        imageVector = ImageVector.vectorResource(if (entry.isDirectory) R.drawable.ic_symbol_folder else workspaceFileIcon(entry.name)),
        contentDescription = null,
        tint = if (entry.isDirectory) ClawTheme.colors.accent else ClawTheme.colors.textMuted,
        modifier = Modifier.size(24.dp),
      )
    }
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
      Text(
        text = entry.name,
        style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold, lineBreak = LineBreak.Heading),
        color = ClawTheme.colors.text,
      )
      detail?.let { Text(text = it, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted) }
    }
    if (entry.isDirectory && !stackDate && date != null) {
      Text(
        text = date,
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Medium, lineHeight = 21.sp, fontFeatureSettings = TABULAR_TEXT_FEATURES),
        color = ClawTheme.colors.textMuted,
      )
    }
  }
}

private val imageExtensions = setOf("avif", "bmp", "gif", "heic", "heif", "jpeg", "jpg", "png", "webp")
private val archiveExtensions = setOf("7z", "bz2", "gz", "rar", "tar", "tgz", "xz", "zip", "zst")

@DrawableRes
private fun workspaceFileIcon(name: String): Int =
  when (name.substringAfterLast('.', missingDelimiterValue = "").lowercase()) {
    in imageExtensions -> R.drawable.ic_symbol_image
    in archiveExtensions -> R.drawable.ic_symbol_folder_zip
    else -> R.drawable.ic_symbol_description
  }

@Composable
private fun WorkspaceFilePreview(
  viewModel: MainViewModel,
  path: String,
  inSheet: Boolean,
  onBack: () -> Unit,
) {
  val context = LocalContext.current
  val connection by viewModel.gatewayConnectionDisplay.collectAsState()
  val gatewayName by viewModel.serverName.collectAsState()
  val isConnected = connection.isConnected
  var file by remember(path) { mutableStateOf<GatewayWorkspaceFile?>(null) }
  var unreadable by remember(path) { mutableStateOf(false) }
  var shareFailed by remember(path) { mutableStateOf(false) }

  LaunchedEffect(path, isConnected) {
    // Retry an unavailable preview on reconnect without replacing an already loaded file.
    if (file != null || !isConnected) return@LaunchedEffect
    unreadable = false
    try {
      file = viewModel.fetchWorkspaceFile(path)
    } catch (cancelled: CancellationException) {
      throw cancelled
    } catch (_: Exception) {
      unreadable = true
    }
  }

  val loaded = file
  val share = { loaded?.let { shareFailed = !shareWorkspaceFile(context, it) } ?: Unit }
  val shareFailure: (@Composable () -> Unit)? =
    if (shareFailed) {
      {
        ClawFooter {
          ClawStatusStrip(
            text = nativeString("Couldn’t share file"),
            icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
            status = ClawStatus.Danger,
            actionLabel = nativeString("Try again"),
            onAction = share,
          )
        }
      }
    } else {
      null
    }
  val unavailable: @Composable () -> Unit = {
    when {
      loaded != null -> {
        WorkspaceMessage(title = nativeString("Empty file"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_description), iconSize = 38.dp, inSheet = inSheet)
      }

      !isConnected && !connection.isConnecting -> {
        WorkspaceMessage(
          title = gatewayName?.let { nativeString("Lost connection to \$name", it) } ?: nativeString("Lost connection to the Gateway"),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
          inSheet = inSheet,
        ) {
          ClawSecondaryButton(nativeString("Reconnect"), viewModel::refreshGatewayConnection)
        }
      }

      unreadable && isConnected -> {
        WorkspaceMessage(title = nativeString("Can’t preview this file"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_description), inSheet = inSheet) {
          ClawSecondaryButton(nativeString("Back to folder"), onBack)
        }
      }

      else -> {
        WorkspacePending(nativeString("Opening file"), inSheet = inSheet)
      }
    }
  }

  val name = path.substringAfterLast('/')
  if (inSheet) {
    WorkspaceTextReader(name = name, text = loaded?.takeUnless { it.isBase64 }?.content, onShare = share, onDismiss = onBack, shareFailure = shareFailure, content = unavailable)
    return
  }

  val image = loaded?.takeIf { it.isBase64 && it.mimeType.startsWith("image/") }?.let { rememberBase64ImageState(it.content) }
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(modifier = Modifier.fillMaxSize()) {
      ClawTopBar(title = name, onNavigate = onBack, titleMaxLines = Int.MAX_VALUE) {
        if (loaded != null && image?.failed != true) {
          ClawPlainIconButton(icon = ImageVector.vectorResource(R.drawable.ic_symbol_share), contentDescription = nativeString("Share file"), onClick = share)
        }
      }
      Box(modifier = Modifier.weight(1f).fillMaxWidth().padding(horizontal = 8.dp), contentAlignment = Alignment.Center) {
        val bitmap = image?.image
        when {
          bitmap != null -> {
            Image(
              bitmap = bitmap,
              contentDescription = name,
              contentScale = ContentScale.FillWidth,
              modifier =
                Modifier
                  .verticalScroll(rememberScrollState())
                  .padding(8.dp)
                  .widthIn(max = 744.dp)
                  .fillMaxWidth()
                  .clip(RoundedCornerShape(12.dp)),
            )
          }

          image?.failed == true -> {
            WorkspaceMessage(title = nativeString("Can’t display this image"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_broken_image)) {
              ClawSecondaryButton(nativeString("Share original"), share)
            }
          }

          image != null -> {
            WorkspacePending(nativeString("Opening file"))
          }

          else -> {
            unavailable()
          }
        }
      }
      shareFailure?.invoke()
    }
  }
}

/** Exports one previewed file through the system share sheet via FileProvider. Returns false when it could not be offered. */
private fun shareWorkspaceFile(
  context: Context,
  file: GatewayWorkspaceFile,
): Boolean {
  // A FileProvider grant can outlive the share sheet. Unique directories keep
  // a later same-basename export from replacing bytes behind an older grant.
  val directory = File(context.cacheDir, "workspace-files/${UUID.randomUUID()}")
  try {
    directory.mkdirs()
    // Server names are plain basenames; keep the guard so a hostile gateway
    // cannot steer the temp write outside the export directory.
    val target = File(directory, file.name.substringAfterLast('/').ifEmpty { "file" })
    target.writeBytes(if (file.isBase64) Base64.decode(file.content, Base64.DEFAULT) else file.content.toByteArray())
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", target)
    val send =
      Intent(Intent.ACTION_SEND).apply {
        type = file.mimeType.ifEmpty { "application/octet-stream" }
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      }
    context.startActivity(Intent.createChooser(send, file.name))
    return true
  } catch (_: Exception) {
    // Only this unpublished attempt is disposable; older URI grants still own their files.
    runCatching { directory.deleteRecursively() }
    return false
  }
}
