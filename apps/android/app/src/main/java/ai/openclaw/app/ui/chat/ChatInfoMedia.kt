package ai.openclaw.app.ui.chat

import ai.openclaw.app.MainViewModel
import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatArtifact
import ai.openclaw.app.chat.ChatComposerOwner
import ai.openclaw.app.chat.ChatMessage
import ai.openclaw.app.chat.loadChatArtifacts
import ai.openclaw.app.gateway.GatewayLoadedImage
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawEmptyState
import ai.openclaw.app.ui.design.ClawLoadingState
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSectionLabel
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.ClawTopBar
import android.text.format.DateFormat
import android.text.format.Formatter
import android.webkit.MimeTypeMap
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val artifactJson = Json { ignoreUnknownKeys = true }
private const val RAIL_LIMIT = 10
private const val TILE_MAX_DIMENSION = 480
private const val DAY_SKELETON = "MMMMd"
private const val DAY_WITH_YEAR_SKELETON = "yMMMMd"

internal sealed interface ChatInfoFiles {
  data object Loading : ChatInfoFiles

  data object Unsupported : ChatInfoFiles

  data object Failed : ChatInfoFiles

  data class Loaded(
    val items: List<ChatArtifact>,
  ) : ChatInfoFiles
}

/** Keeps the last complete list while a reconnect or retry reads it again. */
@Composable
internal fun rememberChatInfoFiles(
  viewModel: MainViewModel,
  owner: ChatComposerOwner,
  connected: Boolean,
  attempt: Int,
): ChatInfoFiles {
  var files by remember(owner) { mutableStateOf<ChatInfoFiles>(ChatInfoFiles.Loading) }
  LaunchedEffect(owner, connected, attempt) {
    if (!connected) return@LaunchedEffect
    val lease = viewModel.chatRequestLease(owner) ?: return@LaunchedEffect
    if (!lease.supportsMethod("artifacts.list")) {
      files = ChatInfoFiles.Unsupported
      return@LaunchedEffect
    }
    if (files == ChatInfoFiles.Failed) files = ChatInfoFiles.Loading
    try {
      files = ChatInfoFiles.Loaded(loadChatArtifacts(lease, artifactJson, owner.sessionKey, owner.agentId))
    } catch (failure: Exception) {
      currentCoroutineContext().ensureActive()
      if (failure !is CancellationException && files !is ChatInfoFiles.Loaded) files = ChatInfoFiles.Failed
    }
  }
  return files
}

/** The latest files, right on Chat info. */
@Composable
internal fun ChatInfoRecentFiles(
  files: ChatInfoFiles,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  onOpen: (ChatArtifact) -> Unit,
  onSeeAll: () -> Unit,
  onRetry: () -> Unit,
  connected: Boolean = true,
) {
  if (files == ChatInfoFiles.Unsupported || (files == ChatInfoFiles.Loading && !connected)) return
  val items = (files as? ChatInfoFiles.Loaded)?.items.orEmpty()
  Row(
    Modifier.fillMaxWidth().padding(start = 12.dp, top = 8.dp, end = 4.dp).heightIn(min = 48.dp),
    verticalAlignment = Alignment.CenterVertically,
  ) {
    ClawSectionLabel(nativeString("Media and files"), Modifier.weight(1f))
    if (items.isNotEmpty()) ClawTextButton(nativeString("See all"), onSeeAll)
  }
  when {
    files == ChatInfoFiles.Failed -> {
      ClawStatusStrip(
        text = nativeString("Couldn’t load media and files"),
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }

    files is ChatInfoFiles.Loaded && items.isEmpty() -> {
      Text(
        nativeString("No attachments yet"),
        Modifier.padding(start = 16.dp, top = 8.dp, end = 16.dp, bottom = 12.dp),
        style = ClawTheme.type.label.copy(fontWeight = FontWeight.Normal),
        color = ClawTheme.colors.textMuted,
      )
    }

    else -> {
      BoxWithConstraints(Modifier.fillMaxWidth()) {
        val tile = ((maxWidth - 16.dp) * 0.3f).coerceIn(96.dp, 144.dp)
        LazyRow(Modifier.heightIn(min = 92.dp), contentPadding = PaddingValues(horizontal = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          items(items.take(RAIL_LIMIT), key = { it.id }) { item ->
            ChatArtifactTile(item, loadImage, { onOpen(item) }, Modifier.width(tile).height(92.dp))
          }
        }
      }
    }
  }
}

@Composable
private fun ChatArtifactTile(
  item: ChatArtifact,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  onOpen: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val label = nativeString("Open \${name}", item.title)
  val thumbnail by produceState<android.graphics.Bitmap?>(null, item.id) {
    if (item.type != "image" || !item.available) return@produceState
    value =
      try {
        loadImage(item.id)?.let { image -> withContext(Dispatchers.Default) { decodeImageBytes(image.bytes, TILE_MAX_DIMENSION) } }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        null
      }
  }
  Box(
    modifier
      .clip(RoundedCornerShape(ClawTheme.radii.card))
      .background(ClawTheme.colors.surface)
      .clickable(role = Role.Button, onClick = onOpen)
      .semantics { contentDescription = label },
    contentAlignment = Alignment.Center,
  ) {
    val image = thumbnail
    if (image != null) {
      Image(image.asImageBitmap(), contentDescription = null, modifier = Modifier.matchParentSize(), contentScale = ContentScale.Crop)
    } else {
      Column(
        Modifier.padding(horizontal = 6.dp, vertical = 10.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(7.dp),
      ) {
        Icon(ImageVector.vectorResource(item.icon()), contentDescription = null, modifier = Modifier.size(24.dp), tint = ClawTheme.colors.accent)
        Text(
          item.title,
          style = ClawTheme.type.captionSmall.copy(fontWeight = FontWeight.SemiBold),
          color = ClawTheme.colors.text,
          textAlign = TextAlign.Center,
          maxLines = 2,
          overflow = TextOverflow.Ellipsis,
        )
      }
    }
  }
}

private fun ChatArtifact.icon(): Int =
  when (type) {
    "image" -> R.drawable.ic_symbol_image
    "video" -> R.drawable.ic_symbol_movie
    "audio" -> R.drawable.ic_symbol_music_note
    else -> R.drawable.ic_symbol_description
  }

/** Photos open in the chat's image viewer, everything else offers Open and Share. */
@Composable
internal fun ChatArtifactViewer(
  item: ChatArtifact,
  viewModel: MainViewModel,
  connected: Boolean,
  onDismiss: () -> Unit,
) {
  if (item.type != "image") {
    ClawSheet(title = item.title, onDismissRequest = onDismiss) {
      val export = rememberChatAttachmentExportUi(viewModel.chatAttachmentExporter, online = connected, reconnect = viewModel::refreshGatewayConnection)
      CompositionLocalProvider(LocalChatAttachmentExport provides export) { ChatFileAttachment(item.asContent()) }
    }
    return
  }
  var attempt by remember(item.id) { mutableIntStateOf(0) }
  var failed by remember(item.id, attempt) { mutableStateOf(false) }
  val photo by produceState<ImageBitmap?>(null, item.id, attempt) {
    value =
      try {
        viewModel.loadChatImageArtifact(item.id)?.let { image -> withContext(Dispatchers.Default) { decodeImageBytes(image.bytes)?.asImageBitmap() } }
      } catch (cancelled: CancellationException) {
        throw cancelled
      } catch (_: Exception) {
        null
      }
    failed = value == null
  }
  val image = photo
  if (image != null) {
    ChatImageViewer(image, onDismiss)
  } else {
    ClawSheet(title = item.title, onDismissRequest = onDismiss) {
      if (failed) {
        ClawStatusStrip(
          text = nativeString("Couldn’t open this photo"),
          modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
          icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
          status = ClawStatus.Danger,
          actionLabel = nativeString("Retry"),
          onAction = { attempt++ },
        )
      } else {
        ClawLoadingState(nativeString("Loading photo"))
      }
    }
  }
}

private enum class ChatFilesTab { Media, Files }

/** Everything the agent shared in this chat, apart from the files of its workspace. */
@Composable
internal fun ChatInfoFilesScreen(
  files: ChatInfoFiles,
  messages: List<ChatMessage>,
  connected: Boolean,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  onOpen: (ChatArtifact) -> Unit,
  onRetry: () -> Unit,
  onBack: () -> Unit,
) {
  BackHandler(onBack = onBack)
  var tab by rememberSaveable { mutableStateOf(ChatFilesTab.Media) }
  val days = remember(messages) { messages.mapNotNull { message -> message.displayPosition?.let { position -> message.timestampMs?.let { position.rawSeq to it } } }.toMap() }
  ClawScaffold(contentPadding = PaddingValues(0.dp)) {
    Column(Modifier.fillMaxSize()) {
      ClawTopBar(title = nativeString("Media and files"), onNavigate = onBack)
      BoxWithConstraints(Modifier.weight(1f)) {
        val gutter = if (maxWidth >= 600.dp) 24.dp else 8.dp
        Column(Modifier.fillMaxSize().padding(horizontal = gutter)) {
          ChatDetailTabs(ChatFilesTab.entries, tab, { tab = it }) {
            when (it) {
              ChatFilesTab.Media -> nativeString("Media")
              ChatFilesTab.Files -> nativeString("Files")
            }
          }
          if (!connected) ClawStatusStrip(nativeString("Offline"), Modifier.padding(horizontal = 8.dp, vertical = 4.dp), icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off))
          when (files) {
            ChatInfoFiles.Loading -> {
              ClawLoadingState(nativeString("Loading media and files"))
            }

            ChatInfoFiles.Failed, ChatInfoFiles.Unsupported -> {
              ClawEmptyState(
                title = if (tab == ChatFilesTab.Media) nativeString("Couldn’t load media") else nativeString("Couldn’t load files"),
                icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
                status = ClawStatus.Danger,
                action = { ClawSecondaryButton(nativeString("Try again"), onRetry) },
              )
            }

            is ChatInfoFiles.Loaded -> {
              ChatFilesGrid(files.items.filter { it.isMedia == (tab == ChatFilesTab.Media) }, tab, days, loadImage, onOpen)
            }
          }
        }
      }
    }
  }
}

@Composable
private fun ChatFilesGrid(
  items: List<ChatArtifact>,
  tab: ChatFilesTab,
  days: Map<Long, Long>,
  loadImage: suspend (String) -> GatewayLoadedImage?,
  onOpen: (ChatArtifact) -> Unit,
) {
  if (items.isEmpty()) {
    ClawEmptyState(title = if (tab == ChatFilesTab.Media) nativeString("No media in this chat") else nativeString("No files in this chat"))
    return
  }
  val context = LocalContext.current
  val groups = remember(items, days) { items.groupBy { item -> item.messageSeq?.let(days::get)?.let(::chatFileDay) } }
  LazyVerticalGrid(
    columns = GridCells.Adaptive(98.dp),
    contentPadding = PaddingValues(start = 8.dp, end = 8.dp, bottom = 12.dp),
    horizontalArrangement = Arrangement.spacedBy(8.dp),
    verticalArrangement = Arrangement.spacedBy(if (tab == ChatFilesTab.Media) 8.dp else 0.dp),
  ) {
    groups.forEach { (day, group) ->
      item(key = "day:$day", span = { GridItemSpan(maxLineSpan) }) {
        ClawSectionLabel(chatFileDayLabel(day), Modifier.padding(start = 4.dp, top = 8.dp, end = 4.dp, bottom = if (tab == ChatFilesTab.Media) 0.dp else 6.dp))
      }
      if (tab == ChatFilesTab.Media) {
        items(group, key = { it.id }) { ChatArtifactTile(it, loadImage, { onOpen(it) }, Modifier.aspectRatio(1f)) }
      } else {
        items(group, key = { it.id }, span = { GridItemSpan(maxLineSpan) }) { item ->
          ClawRow(
            title = item.title,
            detail = listOfNotNull(chatFileType(item), item.sizeBytes?.let { Formatter.formatShortFileSize(context, it) }).joinToString(" · "),
            icon = ImageVector.vectorResource(item.icon()),
            horizontalPadding = 4.dp,
            onClick = { onOpen(item) },
          )
        }
      }
    }
  }
}

private fun chatFileDay(timestampMs: Long): LocalDate = Instant.ofEpochMilli(timestampMs).atZone(ZoneId.systemDefault()).toLocalDate()

/** The list has no dates of its own; items older than the loaded messages share one group. */
private fun chatFileDayLabel(day: LocalDate?): String {
  if (day == null) return nativeString("Earlier")
  val locale = Locale.getDefault()
  val skeleton = DAY_SKELETON.takeIf { day.year == LocalDate.now().year } ?: DAY_WITH_YEAR_SKELETON
  val pattern = DateFormat.getBestDateTimePattern(locale, skeleton)
  return DateTimeFormatter.ofPattern(pattern, locale).format(day)
}

private fun chatFileType(item: ChatArtifact): String? {
  if (item.mimeType == "text/markdown") return nativeString("Markdown")
  val extension = item.title.substringAfterLast('.', "").takeIf { it.length in 1..5 } ?: MimeTypeMap.getSingleton().getExtensionFromMimeType(item.mimeType)
  if (extension.equals("md", ignoreCase = true)) return nativeString("Markdown")
  return extension?.uppercase(Locale.ROOT)
}
