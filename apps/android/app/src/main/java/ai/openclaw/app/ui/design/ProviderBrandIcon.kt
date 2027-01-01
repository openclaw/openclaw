package ai.openclaw.app.ui.design

import android.content.Context
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import coil3.compose.AsyncImagePainter
import coil3.compose.rememberAsyncImagePainter
import java.util.Locale

internal fun providerIconSlug(provider: String): String? {
  val normalized = provider.trim().lowercase(Locale.US)
  return when (normalized) {
    "anthropic", "claude-cli" -> "claude"
    "amazon", "amazon-bedrock", "aws", "aws-bedrock" -> "bedrock"
    "cloudflare-ai-gateway" -> "cloudflare"
    "google", "google-ai", "google-gemini-cli" -> "gemini"
    "copilot-proxy", "github", "github-copilot" -> "copilot"
    "kilocode" -> "kilo"
    "kimi-coding", "moonshot" -> "kimi"
    "microsoft-foundry" -> "microsoft"
    "minimax-portal" -> "minimax"
    "ollama-cloud" -> "ollama"
    "openai", "openai-codex" -> "codex"
    "qwen", "qwen-token-plan" -> "alibaba"
    "stepfun-plan" -> "stepfun"
    "tencent-tokenhub", "tencent-tokenplan" -> "tencent"
    "vercel-ai-gateway" -> "vercel"
    "x-ai", "xai" -> "grok"
    "xiaomi", "xiaomi-token-plan" -> "mimo"
    "google-vertex", "vertex", "vertex-ai" -> "vertexai"
    "hugging-face" -> "huggingface"
    "llama.cpp" -> "llamacpp"
    "lm-studio" -> "lmstudio"
    else -> normalized.filter(Char::isLetterOrDigit).takeIf(String::isNotEmpty)
  }
}

internal fun providerFallbackLabel(provider: String): String =
  provider
    .trim()
    .firstOrNull(Char::isLetterOrDigit)
    ?.uppercaseChar()
    ?.toString()
    .orEmpty()

internal fun providerBrandTintArgb(
  slug: String?,
  dark: Boolean,
): Long? =
  when (slug) {
    "claude" -> if (dark) 0xFFFFAB82L else 0xFFB54B24L
    "gemini" -> if (dark) 0xFF9BBFFFL else 0xFF335DA5L
    else -> null
  }

private var bundledBrands: Set<String>? = null

/** The bundled mark for a provider, or null when we would have to invent one. */
internal fun providerBrandSlug(
  context: Context,
  provider: String,
): String? {
  val slug = providerIconSlug(provider) ?: return null
  val bundled =
    bundledBrands
      ?: context.assets
        .list("")
        .orEmpty()
        .filter { it.startsWith("ProviderIcon-") }
        .mapTo(mutableSetOf()) { it.removePrefix("ProviderIcon-").removeSuffix(".svg") }
        .also { bundledBrands = it }
  return slug.takeIf { it in bundled }
}

private val brandMarks = mutableMapOf<Pair<String, Int>, ImageBitmap>()

/** A provider's mark in one ink. */
@Composable
internal fun ProviderBrandMark(
  slug: String,
  size: Dp,
  tint: Color,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  val key = slug to with(LocalDensity.current) { size.roundToPx() }
  var mark by remember(key) { mutableStateOf(brandMarks[key]) }
  LaunchedEffect(key) {
    if (mark != null) return@LaunchedEffect
    mark = loadImageBitmap(context, "file:///android_asset/ProviderIcon-$slug.svg", key.second)?.also { brandMarks[key] = it }
  }
  Box(modifier.size(size)) {
    mark?.let { Image(it, contentDescription = null, modifier = Modifier.fillMaxSize(), contentScale = ContentScale.Fit, colorFilter = ColorFilter.tint(tint)) }
  }
}

@Composable
internal fun ProviderBrandIcon(
  provider: String,
  size: Dp,
  modifier: Modifier = Modifier,
  tint: Color? = null,
) {
  val slug = providerIconSlug(provider)
  val painter = rememberAsyncImagePainter(slug?.let { "file:///android_asset/ProviderIcon-$it.svg" })
  val painterState by painter.state.collectAsState()
  val iconTint = tint ?: providerBrandTintArgb(slug, dark = ClawTheme.colors.canvas.luminance() < 0.5f)?.let { argb -> Color(argb) } ?: ClawTheme.colors.text

  Box(
    modifier = modifier.size(size),
    contentAlignment = Alignment.Center,
  ) {
    if (painterState is AsyncImagePainter.State.Success) {
      Image(
        painter = painter,
        contentDescription = null,
        modifier = Modifier.fillMaxSize(),
        contentScale = ContentScale.Fit,
        colorFilter = ColorFilter.tint(iconTint),
      )
    } else {
      Surface(
        modifier = Modifier.fillMaxSize(),
        shape = CircleShape,
        color = ClawTheme.colors.surfacePressed,
        contentColor = ClawTheme.colors.textMuted,
      ) {
        Box(contentAlignment = Alignment.Center) {
          Text(
            text = providerFallbackLabel(provider),
            style = ClawTheme.type.caption,
            maxLines = 1,
          )
        }
      }
    }
  }
}
