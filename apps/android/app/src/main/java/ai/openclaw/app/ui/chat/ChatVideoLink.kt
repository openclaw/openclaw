package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatMessageContent
import ai.openclaw.app.chat.ChatWidgetPreview
import ai.openclaw.app.chat.ChatYouTubeVideo
import ai.openclaw.app.chat.parseYouTubeVideo
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.copyTextWithConfirmation
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import android.annotation.SuppressLint
import android.graphics.BitmapFactory
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request
import org.commonmark.node.Code
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.Node
import java.util.Locale
import org.commonmark.node.Image as MarkdownImage

private const val YOUTUBE_COVER_MAX_BYTES = 2 * 1024 * 1024
private val embedTag = Regex("""\[embed\s+([^\]]*?)/]|\[embed\s+([^\]]*?[^\]/])]|\[/embed]""", RegexOption.IGNORE_CASE)
private val embedAttribute = Regex("""(?:^|\s)([A-Za-z_][A-Za-z0-9_-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')""")

/** Turns each live YouTube tag into its own card and leaves tags quoted in code, links or HTML as text. */
internal fun projectYouTubeEmbeds(content: List<ChatMessageContent>): List<ChatMessageContent> {
  if (content.none { it.hasEmbedTag() }) return content
  val structuredIds = content.mapNotNull { parseYouTubeVideo(it.widget?.path)?.id }.toSet()
  val shown = mutableSetOf<ChatYouTubeVideo>()
  return content.flatMap { part ->
    if (!part.hasEmbedTag()) return@flatMap listOf(part)
    val cards = mutableListOf<ChatMessageContent>()
    val prose =
      stripYouTubeTags(part.text.orEmpty()) { video, title ->
        if (video.id !in structuredIds && shown.add(video)) {
          cards += ChatMessageContent(type = "canvas", widget = ChatWidgetPreview(title = title, path = video.watchUrl, preferredHeight = null, sandbox = "scripts"))
        }
      }
    listOfNotNull(part.copy(text = prose).takeIf { prose.isNotBlank() }) + cards
  }
}

private fun ChatMessageContent.hasEmbedTag() = type == "text" && text?.contains("[embed", ignoreCase = true) == true

private fun stripYouTubeTags(
  text: String,
  onVideo: (ChatYouTubeVideo, String?) -> Unit,
): String {
  val literal = literalMarkdownRanges(text)
  val tags =
    embedTag
      .findAll(text)
      .filter { tag -> literal.none { tag.range.first in it } }
      .filter { tag -> text.substring(0, tag.range.first).takeLastWhile { it == '\\' }.length % 2 == 0 }
      .toList()
  return buildString {
    var cursor = 0
    tags.forEachIndexed { index, tag ->
      if (tag.range.first < cursor || tag.value.startsWith("[/")) return@forEachIndexed
      val end = if (tag.value.endsWith("/]")) tag else tags.drop(index + 1).firstOrNull { it.value.startsWith("[/") } ?: return@forEachIndexed
      val attributes =
        embedAttribute.findAll(tag.groupValues[1] + tag.groupValues[2]).associate { it.groupValues[1].lowercase(Locale.US) to (it.groupValues[2] + it.groupValues[3]).trim() }
      if (attributes["target"].let { it != null && it != "assistant_message" }) return@forEachIndexed
      val video = parseYouTubeVideo(attributes["url"]) ?: return@forEachIndexed
      append(text, cursor, tag.range.first)
      cursor = end.range.last + 1
      onVideo(video, attributes["title"]?.takeIf(String::isNotEmpty))
    }
    append(text, cursor, text.length)
  }
}

private fun literalMarkdownRanges(text: String): List<IntRange> {
  val ranges = mutableListOf<IntRange>()

  fun collect(node: Node) {
    val literal =
      node is Code || node is FencedCodeBlock || node is IndentedCodeBlock || node is HtmlBlock || node is Link || node is MarkdownImage ||
        markdownSiblings(node.firstChild).any { it is HtmlInline }
    if (literal) {
      node.sourceSpans.mapTo(ranges) { it.inputIndex until it.inputIndex + it.length }
    } else {
      markdownSiblings(node.firstChild).forEach(::collect)
    }
  }
  collect(parseChatMarkdownWithSourceSpans(text))
  return ranges
}

@Composable
internal fun ChatYouTubeCard(
  video: ChatYouTubeVideo,
  title: String?,
  playbackAllowed: Boolean,
  playbackBlocked: Boolean,
  loadCover: suspend (String) -> ImageBitmap? = ::loadYouTubeCover,
) {
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current
  var cover by remember(video) { mutableStateOf<ImageBitmap?>(null) }
  var failed by remember(video) { mutableStateOf(false) }
  var playing by remember(video) { mutableStateOf(false) }
  var attempt by remember(video) { mutableIntStateOf(0) }
  val playsHere = playbackAllowed && remember { WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) }
  val stop = remember(video) { { playing = false } }

  fun open() {
    runCatching { uriHandler.openUri(video.watchUrl) }
  }

  LaunchedEffect(video, attempt) {
    if (cover == null) cover = loadCover(video.coverUrl)
    failed = cover == null
  }
  LaunchedEffect(playsHere, playbackBlocked) {
    if (!playsHere || playbackBlocked) ChatMediaPlaybackArbiter.stopEmbed(stop)
  }
  LifecycleEventEffect(Lifecycle.Event.ON_STOP) { ChatMediaPlaybackArbiter.stopEmbed(stop) }
  DisposableEffect(stop) {
    onDispose { ChatMediaPlaybackArbiter.stopEmbed(stop) }
  }

  Column(Modifier.fillMaxWidth()) {
    if (failed) {
      ClawStatusStrip(
        text = nativeString("YouTube video unavailable"),
        modifier = Modifier.padding(vertical = 4.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_videocam_off),
        inline = true,
        actionLabel = nativeString("Retry"),
        onAction = {
          failed = false
          attempt += 1
        },
      )
    } else {
      Box(
        modifier =
          Modifier
            .padding(top = 4.dp)
            .fillMaxWidth()
            .aspectRatio(16f / 9f)
            .clip(RoundedCornerShape(18.dp))
            .background(ChatMediaStage),
        contentAlignment = Alignment.Center,
      ) {
        val image = cover
        when {
          playing -> {
            ChatYouTubePlayer(video) {
              ChatMediaPlaybackArbiter.stopEmbed(stop)
              failed = true
            }
          }

          image == null -> {
            ClawSpinner(nativeString("Loading video"), color = Color.White)
          }

          else -> {
            Image(image, contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            Box(
              modifier =
                Modifier
                  .size(56.dp)
                  .clip(CircleShape)
                  .background(ChatMediaStage.copy(alpha = 0.6f))
                  .border(1.dp, Color.White.copy(alpha = 0.18f), CircleShape)
                  .clickable(role = Role.Button) {
                    if (playsHere && !playbackBlocked) {
                      ChatMediaPlaybackArbiter.startEmbed(stop)
                      playing = true
                    } else {
                      open()
                    }
                  },
              contentAlignment = Alignment.Center,
            ) {
              Icon(
                ImageVector.vectorResource(if (playsHere) R.drawable.ic_symbol_play_arrow else R.drawable.ic_symbol_open_in_new),
                contentDescription = if (playsHere) nativeString("Play video") else nativeString("Open on YouTube"),
                modifier = Modifier.size(ClawTheme.spacing.icon),
                tint = Color.White,
              )
            }
          }
        }
      }
    }
    ClawRow(
      title = nativeString("Open on YouTube"),
      modifier =
        Modifier
          .clip(RoundedCornerShape(ClawTheme.radii.card))
          .combinedClickable(
            role = Role.Button,
            onLongClickLabel = nativeString("Copy link"),
            onLongClick = { context.copyTextWithConfirmation("OpenClaw link", video.watchUrl, nativeString("Link copied")) },
            onClick = { open() },
          ),
      detail = title,
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_movie),
      trailing = {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_open_in_new), contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.textMuted)
      },
    )
  }
}

private suspend fun loadYouTubeCover(url: String): ImageBitmap? =
  withContext(Dispatchers.IO) {
    val client = buildWidgetClient(null)
    try {
      client.newCall(Request.Builder().url(url).build()).execute().use { response ->
        if (response.code != 200 || response.body.contentType()?.subtype != "jpeg") return@use null
        val bytes = readBoundedWidgetDocument(response.body.source(), YOUTUBE_COVER_MAX_BYTES) ?: return@use null
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
      }
    } catch (_: java.io.IOException) {
      null
    } finally {
      closeWidgetClientAsync(client)
    }
  }

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun ChatYouTubePlayer(
  video: ChatYouTubeVideo,
  onFailure: () -> Unit,
) {
  val profileName = remember(video) { newInlineWidgetProfileName() }
  val currentOnFailure by rememberUpdatedState(onFailure)
  AndroidView(
    modifier = Modifier.fillMaxSize(),
    factory = { context ->
      createIsolatedWebView(context, profileName).apply {
        settings.allowContentAccess = false
        settings.allowFileAccess = false
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        webViewClient = YouTubePlayerClient(video.playerUrl) { currentOnFailure() }
        // YouTube refuses to play embeds that do not identify the app in the referrer.
        loadUrl(video.playerUrl, mapOf("Referer" to "https://${context.packageName.lowercase(Locale.US)}/"))
      }
    },
    onRelease = { webView ->
      webView.destroy()
      deleteInlineWidgetProfile(profileName)
    },
  )
}

private class YouTubePlayerClient(
  private val playerUrl: String,
  private val onFailure: () -> Unit,
) : WebViewClient() {
  override fun shouldOverrideUrlLoading(
    view: WebView,
    request: WebResourceRequest,
  ): Boolean = request.isForMainFrame && request.url.toString() != playerUrl

  override fun onReceivedError(
    view: WebView,
    request: WebResourceRequest,
    error: WebResourceError,
  ) {
    if (request.isForMainFrame) onFailure()
  }

  override fun onReceivedHttpError(
    view: WebView,
    request: WebResourceRequest,
    errorResponse: WebResourceResponse,
  ) {
    if (request.isForMainFrame) onFailure()
  }

  override fun onRenderProcessGone(
    view: WebView,
    detail: RenderProcessGoneDetail,
  ): Boolean {
    onFailure()
    return true
  }
}
