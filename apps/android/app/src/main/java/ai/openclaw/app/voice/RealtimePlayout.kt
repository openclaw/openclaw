package ai.openclaw.app.voice

import android.media.AudioFormat
import android.media.AudioTimestamp
import android.media.AudioTrack
import android.os.SystemClock
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.selects.onTimeout
import kotlinx.coroutines.selects.select
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.yield
import kotlin.coroutines.coroutineContext

/** The only owner of the realtime AudioTrack. Gateway callbacks enqueue; they never touch it. */
@OptIn(ExperimentalCoroutinesApi::class)
internal class RealtimePlayout(
  scope: CoroutineScope,
  dispatcher: CoroutineDispatcher,
  private val sampleRate: Int,
  private val playbackGain: () -> Float = { 1f },
) {
  class Session(
    val onState: (Boolean, Any?) -> Unit,
    val onMark: (String, Boolean) -> Unit,
    val onFailure: (String) -> Unit,
  ) {
    @Volatile var active = true
      internal set

    @Volatile internal var epoch = 0L

    // Owned by the playout actor: audio lost since the last mark, reported with the next one.
    internal var lostAudio = false
  }

  private sealed interface Command {
    data class Audio(
      val session: Session,
      val epoch: Long,
      val bytes: ByteArray,
      val statusOwner: Any?,
    ) : Command

    data class Mark(
      val session: Session,
      val epoch: Long,
      val name: String,
      val discarded: Boolean,
    ) : Command

    data class RefreshState(
      val session: Session,
      val statusOwner: Any?,
    ) : Command

    data class Clear(
      val session: Session,
      val acknowledge: Boolean,
      val requested: Boolean,
      val completion: CompletableDeferred<Unit>,
    ) : Command
  }

  private data class Mark(
    val name: String,
    val frame: Long,
    val discarded: Boolean,
  )

  // Epoch changes and admission share one lock: new audio can never overtake its clear.
  private val mailboxLock = Any()
  private var queuedBytes = 0L
  private var queuedMedia = 0
  private var queuedRefreshes = 0

  // Refreshes have their own budget; the final 32 slots remain reserved for Clear.
  private val commands =
    Channel<Command>(MAX_QUEUED_MEDIA + MAX_QUEUED_REFRESHES + 32, onUndeliveredElement = {
      if (it is Command.Clear) it.completion.cancel()
    })
  private var track: AudioTrack? = null
  private var gain = 1f
  private var owner: Session? = null
  private var statusOwner: Any? = null
  private var writtenFrames = 0L
  private var markedFrames = 0L
  private val timestamp = AudioTimestamp()
  private var approximateEndMs = 0L
  private var timestampOriginNs = 0L
  private var lastHeadPosition = 0L
  private var stalledMs = 0L
  private val marks = mutableListOf<Mark>()

  @Volatile var isPlaying = false
    private set

  internal companion object {
    // Bytes bound the unplayed backlog. The gateway relay splits output into 20 ms frames and
    // adds a mark per provider chunk, so the entry cap must admit the whole byte budget as
    // 20 ms frames plus one mark each; a smaller entry cap ended long replies at ~77 s.
    const val MAX_QUEUED_BYTES = 12L * 1024 * 1024
    private const val MAX_QUEUED_REFRESHES = 32
    private const val RELAY_FRAME_BYTES = 24_000 * 2 * 20 / 1000
    const val MAX_QUEUED_MEDIA = ((MAX_QUEUED_BYTES + RELAY_FRAME_BYTES - 1) / RELAY_FRAME_BYTES * 2).toInt()
  }

  init {
    scope
      .launch(dispatcher) {
        try {
          while (true) {
            coroutineContext.ensureActive()
            val command =
              select<Command?> {
                commands.onReceive { it }
                if (isPlaying) onTimeout(20) { null }
              }
            if (command == null) {
              poll(periodic = true)
              continue
            }
            if (command !is Command.Clear) {
              synchronized(mailboxLock) {
                if (command is Command.Audio) queuedBytes -= command.bytes.size
                if (command is Command.RefreshState) queuedRefreshes-- else queuedMedia--
              }
            }
            when (command) {
              is Command.Audio -> {
                if (!command.session.active) continue
                if (command.epoch != command.session.epoch) {
                  command.session.lostAudio = true
                  continue
                }
                try {
                  write(command)
                } catch (error: CancellationException) {
                  coroutineContext.ensureActive()
                  fail(command.session, "audio playback stalled")
                } catch (error: RuntimeException) {
                  fail(command.session, error.message ?: "audio playback failed")
                }
              }

              is Command.Mark -> {
                if (!command.session.active) continue
                val discarded = command.discarded || command.session.lostAudio
                command.session.lostAudio = false
                if (owner === command.session) {
                  marks += Mark(command.name, writtenFrames, discarded)
                  markedFrames = writtenFrames
                  // An interrupted mark acknowledges only after the queued clear has flushed audio.
                  if (command.epoch == command.session.epoch) poll()
                } else {
                  command.session.onMark(command.name, discarded)
                }
              }

              is Command.RefreshState -> {
                if (command.session.active) {
                  if (owner === command.session) {
                    statusOwner = command.statusOwner
                    poll()
                    if (isPlaying) command.session.onState(true, command.statusOwner)
                  } else {
                    command.session.onState(false, command.statusOwner)
                  }
                }
              }

              is Command.Clear -> {
                try {
                  if (owner === command.session) retire(command.acknowledge)
                  if (command.requested) command.session.lostAudio = false
                  command.completion.complete(Unit)
                } catch (error: RuntimeException) {
                  command.completion.completeExceptionally(error)
                }
              }
            }
          }
        } finally {
          retire(acknowledge = false)
        }
      }.invokeOnCompletion {
        // Also runs when cancellation wins before the actor body starts.
        commands.cancel()
      }
  }

  fun audio(
    session: Session,
    bytes: ByteArray,
    statusOwner: Any,
  ): (() -> Unit)? = if (bytes.isNotEmpty()) offer(session, bytes.size) { Command.Audio(session, session.epoch, bytes, statusOwner) } else null

  fun mark(
    session: Session,
    name: String,
    discarded: Boolean = false,
  ) = offer(session, 0) { Command.Mark(session, session.epoch, name, discarded) }

  fun refreshState(
    session: Session,
    statusOwner: Any,
  ) = offer(session, 0) { Command.RefreshState(session, statusOwner) }

  private fun offer(
    session: Session,
    bytes: Int,
    command: () -> Command,
  ): (() -> Unit)? {
    val overflow =
      synchronized(mailboxLock) {
        if (!session.active) return null
        val next = command()
        val refresh = next is Command.RefreshState
        val full = if (refresh) queuedRefreshes >= MAX_QUEUED_REFRESHES else queuedMedia >= MAX_QUEUED_MEDIA
        if (full || queuedBytes + bytes > MAX_QUEUED_BYTES || !commands.trySend(next).isSuccess) {
          true
        } else {
          if (refresh) queuedRefreshes++ else queuedMedia++
          queuedBytes += bytes
          false
        }
      }
    if (overflow) {
      clear(session, acknowledge = false)
      // Admission may hold the caller's lifecycle lock; outward failure notification may not.
      return { session.onFailure("audio playback queue overflow") }
    }
    return null
  }

  /** [requested] marks a clear from the Gateway, which already knows that the audio before it is gone. */
  fun clear(
    session: Session,
    acknowledge: Boolean = true,
    requested: Boolean = false,
  ): CompletableDeferred<Unit> =
    synchronized(mailboxLock) {
      session.epoch++
      if (!acknowledge) session.active = false
      CompletableDeferred<Unit>().also { completion ->
        if (!commands.trySend(Command.Clear(session, acknowledge, requested, completion)).isSuccess) completion.cancel()
      }
    }

  private suspend fun write(command: Command.Audio) {
    if (owner !== command.session) {
      retire(acknowledge = false)
      owner = command.session
    }
    statusOwner = command.statusOwner
    val bytes = command.bytes
    val output =
      track ?: AudioTrack
        .Builder()
        .setAudioAttributes(RealtimeCommunicationAudio.playbackAttributes())
        .setAudioFormat(
          AudioFormat
            .Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(sampleRate)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build(),
        ).setTransferMode(AudioTrack.MODE_STREAM)
        .setBufferSizeInBytes(
          maxOf(
            AudioTrack.getMinBufferSize(
              sampleRate,
              AudioFormat.CHANNEL_OUT_MONO,
              AudioFormat.ENCODING_PCM_16BIT,
            ),
            sampleRate * 2 * 240 / 1000,
          ),
        ).build()
        .also {
          track = it
          // Streaming defaults to a full buffer; a short final reply might never start.
          it.setStartThresholdInFrames(1)
        }
    applyGain(output)
    // A timestamp from before an empty buffer cannot predict newly submitted audio after an idle gap.
    if (output.playbackHeadPosition.toLong().and(0xffff_ffffL) >= writtenFrames) timestampOriginNs = System.nanoTime()
    isPlaying = true
    command.session.onState(true, statusOwner)
    if (output.playState != AudioTrack.PLAYSTATE_PLAYING) output.play()
    val bufferMs = output.bufferSizeInFrames.toLong() * 1000 / sampleRate
    withTimeout((bufferMs * 4).coerceAtLeast(400) + bytes.size.toLong() * 1000 / (sampleRate * 2)) {
      var offset = 0
      while (offset < bytes.size && command.session.active && command.epoch == command.session.epoch) {
        val accepted = output.write(bytes, offset, bytes.size - offset, AudioTrack.WRITE_NON_BLOCKING)
        check(accepted >= 0) { "audio playback device error $accepted" }
        if (accepted == 0) {
          delay((bufferMs / 16).coerceIn(2, 10))
        } else {
          offset += accepted
          writtenFrames += accepted / 2
          // Account at acceptance: paced writes have already played part of a large chunk.
          approximateEndMs = maxOf(SystemClock.elapsedRealtime(), approximateEndMs) + accepted.toLong() * 1000 / (sampleRate * 2)
          yield()
        }
      }
    }
    if (!command.session.active || command.epoch != command.session.epoch) {
      command.session.lostAudio = true
      return
    }
    command.session.onState(true, statusOwner)
  }

  // Update on polls as well as writes so buffered speech also follows focus changes.
  private fun applyGain(output: AudioTrack) {
    val next = playbackGain()
    if (next != gain) {
      output.setVolume(next)
      gain = next
    }
  }

  private fun poll(periodic: Boolean = false) {
    val session = owner ?: return
    val output = track ?: return
    applyGain(output)
    val headPosition = output.playbackHeadPosition.toLong().and(0xffff_ffffL)
    // Android timestamps are clock anchors, not completion counters; a drained server anchor can stop advancing.
    // False queries leave the object unchanged, so retain a known future commitment across temporary loss.
    val available = output.getTimestamp(timestamp)
    val nowNs = System.nanoTime()
    val hasTimestamp = (available || timestamp.nanoTime > nowNs) && timestamp.nanoTime >= timestampOriginNs
    val futureNs = if (hasTimestamp) (timestamp.nanoTime - nowNs).coerceAtLeast(0) else 0
    if (futureNs > 0) {
      val remainingNs = futureNs + (writtenFrames - timestamp.framePosition).coerceAtLeast(0) * 1_000_000_000 / sampleRate
      approximateEndMs = maxOf(approximateEndMs, SystemClock.elapsedRealtime() + (remainingNs + 999_999) / 1_000_000)
    }
    val remainingMs = (approximateEndMs - SystemClock.elapsedRealtime()).coerceAtLeast(0)
    val presented =
      if (hasTimestamp) {
        timestamp.framePosition + Math.floorDiv((nowNs - timestamp.nanoTime) * sampleRate, 1_000_000_000)
      } else {
        // Android recommends the approximate head when timestamps are unavailable; retain the PCM-duration floor.
        writtenFrames - (remainingMs * sampleRate + 999) / 1000
      }.coerceIn(0, minOf(headPosition, writtenFrames))
    val waitingForPresentation = if (hasTimestamp) futureNs > 0 else remainingMs > 0
    val ready = marks.filter { it.frame <= presented }
    marks.removeAll(ready.toSet())
    if (session.active) ready.forEach { session.onMark(it.name, it.discarded) }
    stalledMs = if (headPosition > lastHeadPosition || waitingForPresentation) 0 else stalledMs + if (periodic) 20 else 0
    lastHeadPosition = headPosition
    if (presented >= writtenFrames && !waitingForPresentation) {
      stalledMs = 0
      isPlaying = false
      session.onState(false, statusOwner)
    } else if (stalledMs >= (output.bufferSizeInFrames.toLong() * 4_000 / sampleRate).coerceAtLeast(400)) {
      fail(session, "audio playback stalled")
    }
  }

  private fun fail(
    session: Session,
    message: String,
  ) {
    clear(session, acknowledge = false)
    try {
      if (owner === session) retire(acknowledge = false)
    } finally {
      session.onFailure(message)
    }
  }

  private fun retire(acknowledge: Boolean) {
    val session = owner
    val interrupted = isPlaying
    if (interrupted && writtenFrames > markedFrames) session?.lostAudio = true
    try {
      track?.let { output ->
        runCatching { output.pause() }
        runCatching { output.flush() }
        runCatching { output.stop() }
        output.release()
      }
    } finally {
      track = null
      gain = 1f
      owner = null
      writtenFrames = 0
      markedFrames = 0
      approximateEndMs = 0
      timestamp.nanoTime = 0
      lastHeadPosition = 0
      stalledMs = 0
      isPlaying = false
      session?.onState(false, statusOwner)
      statusOwner = null
      val retired = marks.toList()
      marks.clear()
      if (acknowledge && session?.active == true) retired.forEach { session.onMark(it.name, it.discarded || interrupted) }
    }
  }
}
