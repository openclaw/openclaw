package ai.openclaw.app.ui.design

import android.content.Context
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import coil3.SingletonImageLoader
import coil3.request.ImageRequest
import coil3.size.Scale
import coil3.toBitmap

/** Resumes on the caller's thread, so a frame being composed never races the image that just finished loading. */
internal suspend fun loadImageBitmap(
  context: Context,
  data: String,
  sizePx: Int,
  scale: Scale = Scale.FIT,
): ImageBitmap? {
  val request =
    ImageRequest
      .Builder(context)
      .data(data)
      .size(sizePx)
      .scale(scale)
      .build()
  return SingletonImageLoader
    .get(context)
    .execute(request)
    .image
    ?.toBitmap()
    ?.asImageBitmap()
}
