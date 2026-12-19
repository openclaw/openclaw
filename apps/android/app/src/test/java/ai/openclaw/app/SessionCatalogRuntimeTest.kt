package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.ExperimentalForInheritanceCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.future.await
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.util.ReflectionHelpers
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.coroutines.Continuation
import kotlin.coroutines.intrinsics.suspendCoroutineUninterceptedOrReturn

@OptIn(ExperimentalCoroutinesApi::class)
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class SessionCatalogRuntimeTest {
  @Test
  fun olderProgressCannotPopulateAnotherAgentsCatalogWhenItsRefreshFails() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val releaseMain = CompletableDeferred<Unit>()
      val releaseWork = CompletableDeferred<Unit>()
      val progressHandled = CompletableDeferred<Unit>()
      var progressThread: Thread? = null
      try {
        gateway.respond = respond@{ wire ->
          if (wire.method != "sessions.catalog.list") return@respond null
          val request = wire.params
          when (request["agentId"]?.jsonPrimitive?.content) {
            "main" -> {
              releaseMain.await()
              """{"catalogs":[]}"""
            }

            "work" -> {
              releaseWork.await()
              throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "Work catalog unavailable"))
            }

            else -> {
              error("Unexpected catalog request")
            }
          }
        }

        val mainRefresh =
          gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        val progressId =
          gateway
            .request("sessions.catalog.list")
            .params
            .getValue("progressId")
            .jsonPrimitive.content
        val progress =
          """{"progressId":"$progressId","agentId":"main","catalog":{"id":"codex","label":"Main catalog","hosts":[{"hostId":"desktop","label":"Desktop","kind":"node","connected":true,"sessions":[{"threadId":"main-thread","status":"idle","canContinue":true}]}]}}"""
        val eventHandler =
          NodeRuntime::class.java
            .getDeclaredMethod("handleGatewayEvent", String::class.java, String::class.java)
            .apply { isAccessible = true }
        eventHandler.invoke(runtime, "sessions.catalog.host", progress)
        assertEquals(
          "Main catalog",
          runtime.sessionCatalogState.value.catalogs
            .single()
            .label,
        )

        val delayedProgress =
          Thread {
            try {
              eventHandler.invoke(runtime, "sessions.catalog.host", progress)
              progressHandled.complete(Unit)
            } catch (err: Throwable) {
              progressHandled.completeExceptionally(err)
            }
          }
        progressThread = delayedProgress
        onNextCatalogRead(runtime) { holdsDataLock ->
          check(holdsDataLock)
          delayedProgress.start()
          val deadline = System.nanoTime() + 2_000_000_000L
          while (delayedProgress.state != Thread.State.BLOCKED && System.nanoTime() < deadline) {
            Thread.yield()
          }
          assertEquals("Progress must wait for catalog publication", Thread.State.BLOCKED, delayedProgress.state)
        }
        val workRefresh = gateway.captureRefresh { runtime.refreshSessionCatalog("work") }
        gateway.clock.runCurrent()
        assertEquals("work", runtime.sessionCatalogState.value.agentId)
        assertTrue("Replacement refresh must own publication before progress resumes", runtime.sessionCatalogState.value.loading)
        withTimeout(2_000) { progressHandled.await() }
        gateway.request("sessions.catalog.list")
        releaseWork.complete(Unit)
        gateway.await { workRefresh.isCompleted }
        releaseMain.complete(Unit)
        gateway.await { mainRefresh.isCompleted }

        val state = runtime.sessionCatalogState.value
        assertEquals("work", state.agentId)
        assertFalse(state.loading)
        assertTrue(!state.errorText.isNullOrBlank())
        assertTrue("Late main progress must not survive the work agent's failed refresh", state.catalogs.isEmpty())
      } finally {
        releaseMain.complete(Unit)
        releaseWork.complete(Unit)
        progressThread?.join(2_000)
        gateway.close()
      }
    }

  @Test
  fun loadMoreDuringRefreshIsIgnoredAndRetryKeepsTheAppendedPage() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val releaseRefresh = CompletableDeferred<Unit>()
      val failExpandedRefresh = AtomicBoolean(false)
      try {
        ReflectionHelpers.getField<MutableStateFlow<SessionCatalogState>>(runtime, "_sessionCatalogState").value =
          SessionCatalogState(
            agentId = "main",
            catalogs =
              listOf(
                SessionCatalog(
                  id = "codex",
                  label = "Codex",
                  hosts =
                    listOf(
                      SessionCatalogHost(
                        hostId = "desktop",
                        label = "Desktop",
                        connected = true,
                        sessions = emptyList(),
                        nextCursor = "cursor-2",
                      ),
                    ),
                ),
              ),
          )
        gateway.respond = respond@{ wire ->
          if (wire.method != "sessions.catalog.list") return@respond null
          val request = wire.params
          if ("cursors" in request) {
            if (failExpandedRefresh.get()) throw GatewayRequestRejected(ErrorShape("UNAVAILABLE", "Synthetic catalog page failure"))
            """{"catalogs":[{"id":"codex","label":"Codex","hosts":[{"hostId":"desktop","label":"Desktop","kind":"node","connected":true,"sessions":[{"threadId":"page-2","status":"idle","canContinue":true}]}]}]}"""
          } else {
            releaseRefresh.await()
            """{"catalogs":[{"id":"codex","label":"Codex","hosts":[{"hostId":"desktop","label":"Desktop","kind":"node","connected":true,"nextCursor":"cursor-2","sessions":[{"threadId":"first","status":"idle","canContinue":true}]}]}]}"""
          }
        }

        val refresh = gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        gateway.request("sessions.catalog.list")
        val ignoredRefresh =
          gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        gateway.await { ignoredRefresh.isCompleted }
        val ignoredLoadMore =
          gateway.captureRefresh { runtime.loadMoreSessionCatalog("codex") }
        gateway.await { ignoredLoadMore.isCompleted }
        gateway.awaitWire()
        assertFalse(gateway.requests.any { it.method == "sessions.catalog.list" && "cursors" in it.params })

        releaseRefresh.complete(Unit)
        gateway.await { refresh.isCompleted }

        val retriedLoadMore =
          gateway.captureRefresh { runtime.loadMoreSessionCatalog("codex") }
        gateway.request("sessions.catalog.list")
        gateway.await { retriedLoadMore.isCompleted }

        val state = runtime.sessionCatalogState.value
        assertEquals(
          listOf("first", "page-2"),
          state.catalogs
            .single()
            .hosts
            .single()
            .sessions
            .map(SessionCatalogEntry::threadId),
        )
        assertEquals(1, state.loadedPageDepthsByHost[sessionCatalogHostKey("codex", "desktop")])

        failExpandedRefresh.set(true)
        val failed = gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        gateway.await { failed.isCompleted }

        val failedRefresh = runtime.sessionCatalogState.value
        assertFalse(failedRefresh.loading)
        assertEquals(state.catalogs, failedRefresh.catalogs)
        assertEquals(state.loadedPageDepthsByHost, failedRefresh.loadedPageDepthsByHost)
        assertTrue("A failed expanded-page refresh must remain visible", !failedRefresh.errorText.isNullOrBlank())
      } finally {
        releaseRefresh.complete(Unit)
        gateway.close()
      }
    }

  @Test
  fun paginationCannotLeaveLoadingStateAfterAnotherAgentsRefresh() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val paginationStarted = CompletableDeferred<Unit>()
      val workPublished = CompletableFuture<Unit>()
      var pagination: Deferred<Unit>? = null
      try {
        gateway.respond = respond@{ wire ->
          if (wire.method != "sessions.catalog.list") return@respond null
          val request = wire.params
          val agentId = requireNotNull(request["agentId"]).jsonPrimitive.content
          val page = "cursors" in request
          if (page && agentId == "main") {
            paginationStarted.complete(Unit)
            workPublished.await()
          }
          val threadId = if (page) "$agentId-next" else "$agentId-first"
          val nextCursor = if (page) "null" else "\"$agentId-cursor\""
          """{"catalogs":[{"id":"codex","label":"$agentId catalog","hosts":[{"hostId":"desktop","label":"Desktop","kind":"node","connected":true,"nextCursor":$nextCursor,"sessions":[{"threadId":"$threadId","status":"idle","canContinue":true}]}]}]}"""
        }
        val initial = gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        gateway.await { initial.isCompleted }
        assertEquals("main", runtime.sessionCatalogState.value.agentId)
        assertFalse(runtime.sessionCatalogState.value.loading)

        val delayedPagination =
          async(Dispatchers.IO) {
            // An unguarded read can retain the main snapshot across the switch.
            // An admitted main page can instead receive its reply after work is published.
            onNextCatalogRead(runtime) { holdsDataLock ->
              if (!holdsDataLock) {
                paginationStarted.complete(Unit)
                workPublished.join()
              }
            }
            invokeLoadMoreSessionCatalogFromGateway(runtime, "codex")
          }
        pagination = delayedPagination
        gateway.await { paginationStarted.isCompleted }

        val replacement = gateway.captureRefresh { runtime.refreshSessionCatalog("work") }
        gateway.await { replacement.isCompleted }
        val refreshed = runtime.sessionCatalogState.value
        assertEquals("work", refreshed.agentId)
        assertFalse(refreshed.loading)
        workPublished.complete(Unit)
        gateway.await { delayedPagination.isCompleted }
        delayedPagination.await()

        fun checkedPageAgents(): Set<String> =
          buildSet {
            for (request in gateway.requests) {
              if (request.method != "sessions.catalog.list") continue
              val cursors = request.params["cursors"]?.jsonObject ?: continue
              val agent =
                request.params
                  .getValue("agentId")
                  .jsonPrimitive.content
              assertEquals("Page cursor must belong to the requested agent", "$agent-cursor", cursors.getValue("desktop").jsonPrimitive.content)
              add(agent)
            }
          }

        val replaced = runtime.sessionCatalogState.value
        assertEquals("Retired pagination must keep the replacement agent", "work", replaced.agentId)
        assertTrue("Retired pagination must clear its loading marker", replaced.loadingMoreCatalogIds.isEmpty())
        if ("main" in checkedPageAgents()) {
          assertEquals("A late main page must not change the published work catalog", refreshed, replaced)
        }
        val nextPage = gateway.captureRefresh { runtime.loadMoreSessionCatalog("codex") }
        gateway.await { nextPage.isCompleted }
        assertTrue("Pagination must request the work page", "work" in checkedPageAgents())
        val state = runtime.sessionCatalogState.value
        assertEquals("work", state.agentId)
        assertTrue(state.loadingMoreCatalogIds.isEmpty())
        val sessions =
          state.catalogs
            .single()
            .hosts
            .single()
            .sessions
        assertEquals(listOf("work-first", "work-next"), sessions.map { it.threadId })
        assertTrue(sessions.all { it.agentId == "work" })
      } finally {
        workPublished.complete(Unit)
        withContext(NonCancellable) { pagination?.cancelAndJoin() }
        gateway.close()
      }
    }

  @Test
  fun newerAgentRefreshPublishesWithoutWaitingForTheOlderNetworkCall() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      val releaseMain = CompletableDeferred<Unit>()
      try {
        gateway.respond = respond@{ wire ->
          if (wire.method != "sessions.catalog.list") return@respond null
          val agentId = wire.params["agentId"]?.jsonPrimitive?.content
          when (agentId) {
            "main" -> {
              releaseMain.await()
              """{"catalogs":[{"id":"codex","label":"Main catalog","hosts":[]}]}"""
            }

            "work" -> {
              """{"catalogs":[{"id":"codex","label":"Work catalog","hosts":[]}]}"""
            }

            else -> {
              error("Unexpected agent: $agentId")
            }
          }
        }

        val mainRefresh =
          gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        gateway.request("sessions.catalog.list")

        val workRefresh =
          gateway.captureRefresh { runtime.refreshSessionCatalog("work") }
        gateway.request("sessions.catalog.list")
        gateway.await { workRefresh.isCompleted }

        assertEquals("work", runtime.sessionCatalogState.value.agentId)
        assertEquals(
          "Work catalog",
          runtime.sessionCatalogState.value.catalogs
            .single()
            .label,
        )
        assertFalse(runtime.sessionCatalogState.value.loading)

        releaseMain.complete(Unit)
        gateway.await { mainRefresh.isCompleted }

        assertEquals("work", runtime.sessionCatalogState.value.agentId)
        assertEquals(
          "Work catalog",
          runtime.sessionCatalogState.value.catalogs
            .single()
            .label,
        )
      } finally {
        releaseMain.complete(Unit)
        gateway.close()
      }
    }

  @Test
  fun completedRefreshRetiresProgressOwner() =
    runBlocking {
      val gateway = createGateway()
      val runtime = gateway.runtime
      try {
        gateway.respond = { request -> if (request.method == "sessions.catalog.list") """{"catalogs":[]}""" else null }
        val refresh = gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        val request = gateway.request("sessions.catalog.list")
        val progressId = request.params["progressId"]?.jsonPrimitive?.content
        assertTrue(!progressId.isNullOrBlank())
        gateway.await { refresh.isCompleted }
        val owner = ReflectionHelpers.getField<AtomicReference<Any?>>(runtime, "sessionCatalogProgressOwner")
        assertNull(owner.get())
      } finally {
        gateway.close()
      }
    }

  @OptIn(ExperimentalForInheritanceCoroutinesApi::class)
  private fun onNextCatalogRead(
    runtime: NodeRuntime,
    onRead: (holdsDataLock: Boolean) -> Unit,
  ) {
    val state = ReflectionHelpers.getField<MutableStateFlow<SessionCatalogState>>(runtime, "_sessionCatalogState")
    val dataLock = ReflectionHelpers.getField<Any>(runtime, "gatewayDataScopeLock")
    val reader = Thread.currentThread()
    ReflectionHelpers.setField(
      runtime,
      "_sessionCatalogState",
      object : MutableStateFlow<SessionCatalogState> by state {
        override var value: SessionCatalogState
          get() {
            val snapshot = state.value
            if (Thread.currentThread() === reader) {
              ReflectionHelpers.setField(runtime, "_sessionCatalogState", state)
              onRead(Thread.holdsLock(dataLock))
            }
            return snapshot
          }
          set(value) {
            state.value = value
          }
      },
    )
  }

  private suspend fun createGateway(): NodeRuntimeGatewayTestFixture {
    val app = RuntimeEnvironment.getApplication()
    val prefs = app.getSharedPreferences("openclaw.node.session.catalog.test.${UUID.randomUUID()}", Context.MODE_PRIVATE)
    val runtime = NodeRuntime(app, SecurePrefs(app, securePrefsOverride = prefs))
    val gateway = NodeRuntimeGatewayTestFixture(runtime)
    try {
      gateway.connect(methods = setOf("agents.list", "sessions.catalog.list"))
      gateway.await { runtime.sessionCatalogAvailable.value }
      gateway.controlRuntimeTime()
      return gateway
    } catch (error: Throwable) {
      gateway.close()
      throw error
    }
  }

  private suspend fun invokeLoadMoreSessionCatalogFromGateway(
    runtime: NodeRuntime,
    catalogId: String,
  ) = suspendCoroutineUninterceptedOrReturn<Unit> { continuation ->
    NodeRuntime::class.java
      .getDeclaredMethod("loadMoreSessionCatalogFromGateway", String::class.java, Continuation::class.java)
      .apply { isAccessible = true }
      .invoke(runtime, catalogId, continuation)
  }
}
