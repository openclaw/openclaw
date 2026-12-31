package ai.openclaw.app.voice

import com.sun.jna.Library
import com.sun.jna.Native
import com.sun.jna.NativeLong
import com.sun.jna.Pointer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.io.File

internal interface TinyAsrLibrary : Library {
  fun tinyasr_load_file(
    modelPath: String,
    voiceDetectorPath: String,
    error: ByteArray,
    errorLength: NativeLong,
  ): Pointer?

  fun tinyasr_set_threads(
    models: Pointer,
    threads: Int,
  )

  fun tinyasr_free(models: Pointer)

  fun tinyasr_session_new(
    models: Pointer,
    language: String,
    clock: Pointer?,
    beam: Int,
    lowCpu: Int,
    error: ByteArray,
    errorLength: NativeLong,
  ): Pointer?

  fun tinyasr_session_set_context(
    session: Pointer,
    title: String?,
    description: String?,
    caption: String?,
    score: Float,
  )

  fun tinyasr_session_push(
    session: Pointer,
    samples: FloatArray,
    count: NativeLong,
  ): String?

  fun tinyasr_session_finish(session: Pointer): String?

  fun tinyasr_session_free(session: Pointer)
}

internal interface SchedulerLibrary : Library {
  fun sched_setaffinity(
    thread: Int,
    maskBytes: NativeLong,
    mask: LongArray,
  ): Int
}

internal class TinyAsrSession(
  files: DictationPacks.Files,
) : AutoCloseable {
  private val models: Pointer
  private val session: Pointer

  init {
    val error = ByteArray(512)
    val errorLength = NativeLong(error.size.toLong())
    models =
      checkNotNull(library.tinyasr_load_file(files.model.path, files.voiceDetector.path, error, errorLength)) {
        Native.toString(error, "UTF-8")
      }
    library.tinyasr_set_threads(models, pinToFastCores())
    val opened = library.tinyasr_session_new(models, files.languageCode, null, 0, 0, error, errorLength)
    if (opened == null) {
      library.tinyasr_free(models)
      error(Native.toString(error, "UTF-8"))
    }
    session = opened
    library.tinyasr_session_set_context(session, null, files.vocabulary, null, 0f)
  }

  fun push(samples: FloatArray): String? = library.tinyasr_session_push(session, samples, NativeLong(samples.size.toLong()))

  fun finish(): String? = library.tinyasr_session_finish(session)

  override fun close() {
    library.tinyasr_session_free(session)
    library.tinyasr_free(models)
  }

  private companion object {
    val library: TinyAsrLibrary by lazy {
      Native.load("tinyasr", TinyAsrLibrary::class.java, mapOf(Library.OPTION_STRING_ENCODING to "UTF-8"))
    }

    fun pinToFastCores(): Int {
      val capacities =
        generateSequence(0) { it + 1 }
          .map { File("/sys/devices/system/cpu/cpu$it/cpu_capacity") }
          .takeWhile(File::canRead)
          .map { it.readText().trim().toInt() }
          .toList()
      val fastest = capacities.maxOrNull() ?: return 1
      val cores = capacities.indices.filter { capacities[it] * 10 >= fastest * 9 }.take(4)
      val mask = cores.fold(0L) { mask, core -> mask or (1L shl core) }
      val scheduler = Native.load("c", SchedulerLibrary::class.java)
      return if (scheduler.sched_setaffinity(0, NativeLong(Long.SIZE_BYTES.toLong()), longArrayOf(mask)) == 0) cores.size else 1
    }
  }
}

internal class TinyAsrTranscript {
  @Serializable
  private data class Word(
    val text: String,
    val end: Double,
    val join: Boolean = false,
  )

  @Serializable
  private data class Event(
    val type: String,
    val words: List<Word> = emptyList(),
    val open: List<Word> = emptyList(),
    val tail: List<Word> = emptyList(),
    val at: Double = 0.0,
  )

  private var committed = emptyList<Word>()
  private var open = emptyList<Word>()
  private var pausedAt = 0.0

  val text: String
    get() =
      (committed + open)
        .fold(StringBuilder()) { text, word ->
          if (text.isNotEmpty() && !word.join) text.append(' ')
          text.append(word.text)
        }.removeSuffix("...")
        .toString()

  fun apply(events: String?) {
    json.decodeFromString<List<Event>>(events ?: return).forEach { event ->
      when (event.type) {
        "commit" -> {
          committed = committed + event.words
          open = emptyList()
        }

        "partial" -> {
          open = (event.open + event.tail).ifEmpty { open }
        }

        "eou" -> {
          pausedAt = event.at
        }
      }
    }
  }

  fun speechEnded(heardSeconds: Double): Boolean {
    val lastWord = (open.lastOrNull() ?: committed.lastOrNull())?.end ?: return heardSeconds >= NO_SPEECH_SECONDS
    val pausedSinceLastWord = pausedAt >= lastWord && heardSeconds - pausedAt >= PAUSE_SECONDS
    return pausedSinceLastWord || heardSeconds - lastWord >= SILENCE_SECONDS
  }

  private companion object {
    const val NO_SPEECH_SECONDS = 8.0
    const val PAUSE_SECONDS = 2.5
    const val SILENCE_SECONDS = 4.0
    val json = Json { ignoreUnknownKeys = true }
  }
}
