package ai.openclaw.app

import ai.openclaw.app.gateway.ErrorShape
import ai.openclaw.app.gateway.GatewayRequestRejected
import android.content.Context
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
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
import java.util.concurrent.Executors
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
        val dataLock = ReflectionHelpers.getField<Any>(runtime, "gatewayDataScopeLock")
        val workRefresh =
          synchronized(dataLock) {
            delayedProgress.start()
            val deadline = System.nanoTime() + 2_000_000_000L
            while (delayedProgress.state != Thread.State.BLOCKED && System.nanoTime() < deadline) {
              Thread.yield()
            }
            assertEquals("Progress must wait at the held publication lock", Thread.State.BLOCKED, delayedProgress.state)
            val refresh =
              gateway.captureRefresh { runtime.refreshSessionCatalog("work") }
            gateway.clock.runCurrent()
            assertEquals("work", runtime.sessionCatalogState.value.agentId)
            assertTrue("Replacement refresh must own publication before progress resumes", runtime.sessionCatalogState.value.loading)
            refresh
          }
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
      val paginationDispatcher = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
      val paginationMutex = ReflectionHelpers.getField<Mutex>(runtime, "sessionCatalogListMutex")
      val admissionOwner = Any()
      var pagination: Deferred<Unit>? = null
      try {
        gateway.respond = respond@{ wire ->
          if (wire.method != "sessions.catalog.list") return@respond null
          val request = wire.params
          val agentId = requireNotNull(request["agentId"]).jsonPrimitive.content
          val threadId = if ("cursors" in request) "$agentId-next" else "$agentId-first"
          """{"catalogs":[{"id":"codex","label":"Catalog","hosts":[{"hostId":"desktop","label":"Desktop","kind":"node","connected":true,"nextCursor":"cursor-2","sessions":[{"threadId":"$threadId","status":"idle","canContinue":true}]}]}]}"""
        }
        val initial = gateway.captureRefresh { runtime.refreshSessionCatalog("main") }
        gateway.await { initial.isCompleted }
        assertEquals("main", runtime.sessionCatalogState.value.agentId)
        assertFalse(runtime.sessionCatalogState.value.loading)

        val paginationThread = withContext(paginationDispatcher) { Thread.currentThread() }
        paginationMutex.lock(admissionOwner)
        val delayedPagination =
          async(paginationDispatcher, start = CoroutineStart.UNDISPATCHED) {
            invokeLoadMoreSessionCatalogFromGateway(runtime, "codex")
          }
        pagination = delayedPagination
        assertFalse("Pagination must be waiting for admission", delayedPagination.isCompleted)
        val dataLock = ReflectionHelpers.getField<Any>(runtime, "gatewayDataScopeLock")
        synchronized(dataLock) {
          // Reach coroutine admission before the bounded monitor wait, excluding cold worker startup.
          paginationMutex.unlock(admissionOwner)
          val deadline = System.nanoTime() + 2_000_000_000L
          while (paginationThread.state != Thread.State.BLOCKED && System.nanoTime() < deadline) {
            Thread.yield()
          }
          assertEquals("Pagination must wait at the held data lock", Thread.State.BLOCKED, paginationThread.state)
          val replacement =
            gateway.captureRefresh { runtime.refreshSessionCatalog("work") }
          val replacementDeadline = System.nanoTime() + 2_000_000_000L
          while (!replacement.isCompleted && System.nanoTime() < replacementDeadline) {
            gateway.clock.runCurrent()
            Thread.yield()
          }
          assertTrue("The replacement refresh must finish before pagination resumes", replacement.isCompleted)
          assertEquals("work", runtime.sessionCatalogState.value.agentId)
          assertFalse(runtime.sessionCatalogState.value.loading)
        }
        withTimeout(2_000) { delayedPagination.await() }

        val state = runtime.sessionCatalogState.value
        assertEquals("work", state.agentId)
        assertTrue(
          "Retired pagination must not leave the replacement catalog loading more",
          state.loadingMoreCatalogIds.isEmpty(),
        )
        assertTrue(
          state.catalogs
            .single()
            .hosts
            .single()
            .sessions
            .all { it.agentId == "work" },
        )
      } finally {
        if (paginationMutex.holdsLock(admissionOwner)) paginationMutex.unlock(admissionOwner)
        withContext(NonCancellable) { pagination?.cancelAndJoin() }
        paginationDispatcher.close()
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
