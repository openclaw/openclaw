package ai.openclaw.app.gateway

import android.net.DnsResolver
import android.net.Network
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.CancellationSignal
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.ClassName
import org.robolectric.annotation.Config
import org.robolectric.annotation.Implementation
import org.robolectric.annotation.Implements
import org.robolectric.annotation.Resetter
import org.robolectric.shadow.api.Shadow
import org.robolectric.shadows.ShadowNsdManager
import org.xbill.DNS.ARecord
import org.xbill.DNS.DClass
import org.xbill.DNS.Flags
import org.xbill.DNS.Message
import org.xbill.DNS.Name
import org.xbill.DNS.PTRRecord
import org.xbill.DNS.Rcode
import org.xbill.DNS.SRVRecord
import org.xbill.DNS.Section
import org.xbill.DNS.TXTRecord
import org.xbill.DNS.Type
import java.net.Inet6Address
import java.net.InetAddress
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], shadows = [ServiceInfoNsdShadow::class])
class GatewayDiscoveryTest {
  private val scope = CoroutineScope(SupervisorJob())

  @After
  fun tearDown() {
    scope.cancel()
  }

  @Test
  @Config(shadows = [WideAreaPacketDnsShadow::class])
  fun wideAreaDiscoveryReusesSrvResponseForItsAdditionalAddress() =
    runBlocking {
      val dns = Shadow.extract<WideAreaPacketDnsShadow>(DnsResolver::class.java.getMethod("getInstance").invoke(null))
      val discovery = GatewayDiscovery(RuntimeEnvironment.getApplication(), scope)
      // Supply the optional domain without changing the process environment; DNS and publication stay real.
      GatewayDiscovery::class.java
        .getDeclaredMethod("startUnicastDiscovery", String::class.java)
        .apply { isAccessible = true }
        .invoke(discovery, "example.test.")

      val endpoint =
        try {
          withTimeout(5_000) { discovery.gateways.first { it.isNotEmpty() }.single() }
        } finally {
          scope.cancel()
        }

      assertEquals("192.0.2.20", endpoint.host)
      assertEquals(18789, endpoint.port)
      assertEquals("Study Gateway", endpoint.name)
      assertEquals(
        listOf(
          "_openclaw-gw._tcp.example.test." to Type.PTR,
          "Desk._openclaw-gw._tcp.example.test." to Type.SRV,
          "Desk._openclaw-gw._tcp.example.test." to Type.TXT,
        ),
        dns.queries.toList(),
      )
    }

  @Test
  fun discoveredGatewaySkipsScopedIpv6WhenIpv4IsAvailable() {
    val discovery = discoverGateway(scopedIpv6(), InetAddress.getByName("127.0.0.1"))

    assertEquals("127.0.0.1", discovery.discoveredHost())
  }

  @Test
  fun discoveredGatewayOmitsUndialableScopedIpv6OnlyAddress() {
    val discovery = discoverGateway(scopedIpv6())

    assertTrue(discovery.gateways.value.isEmpty())
  }

  @Test
  fun discoveredGatewayPreservesFirstUnscopedIpv6Address() {
    val ipv6 = InetAddress.getByName("2001:db8::1")
    val discovery = discoverGateway(ipv6, InetAddress.getByName("127.0.0.1"))

    assertEquals(ipv6.hostAddress, discovery.discoveredHost())
  }

  @Test
  fun discoveredGatewayPreservesIpv4BeforeScopedIpv6() {
    val discovery = discoverGateway(InetAddress.getByName("127.0.0.1"), scopedIpv6())

    assertEquals("127.0.0.1", discovery.discoveredHost())
  }

  @Test
  fun discoveredGatewayDecodesInstanceNamesOnceAndPreservesTxtText() {
    val harness = modernDiscovery()
    val service = modernService("127.0.0.1").apply { serviceName = "Claw \\092123" }
    val registration = harness.found(service)
    registration.deliver { onServiceUpdated(service) }
    assertEquals(
      "Claw \\123",
      harness.discovery.gateways.value
        .single()
        .name,
    )

    val displayName = "Claw \\123 \"Café\" 🦞"
    service.setAttribute("displayName", displayName.toByteArray(Charsets.UTF_8))
    registration.deliver { onServiceUpdated(service) }
    assertEquals(
      displayName,
      harness.discovery.gateways.value
        .single()
        .name,
    )
  }

  @Test
  fun retiredServiceUpdateCannotResurrectALostGateway() {
    val harness = modernDiscovery()
    val service = modernService("127.0.0.1")
    val registration = harness.found(service)
    registration.deliver { onServiceUpdated(service) }
    harness.listener.onServiceLost(service)
    assertTrue(
      harness.discovery.gateways.value
        .isEmpty(),
    )

    // Android can retain a captured listener even after unregister has been requested.
    registration.deliver { onServiceUpdated(service) }

    assertTrue(
      harness.discovery.gateways.value
        .isEmpty(),
    )
  }

  @Test
  fun retiredCallbacksCannotReplaceOrRemoveRediscoveredGateway() {
    val harness = modernDiscovery()
    val old = modernService("127.0.0.1")
    val replacement = modernService("127.0.0.2")
    val retired = harness.found(old)
    retired.deliver { onServiceUpdated(old) }
    harness.listener.onServiceLost(old)
    val current = harness.found(replacement)
    current.deliver { onServiceUpdated(replacement) }

    retired.deliver { onServiceUpdated(old) }
    assertEquals("127.0.0.2", harness.discovery.discoveredHost())
    retired.deliver { onServiceLost() }
    assertEquals("127.0.0.2", harness.discovery.discoveredHost())
    retired.deliver { onServiceInfoCallbackUnregistered() }
    // The old terminal callback must not retire the replacement registration either.
    current.deliver { onServiceUpdated(modernService("127.0.0.3")) }
    assertEquals("127.0.0.3", harness.discovery.discoveredHost())
  }

  @Test
  fun currentRegistrationPublishesUpdatesAndLossInDeliveryOrder() {
    val harness = modernDiscovery()
    val service = modernService("127.0.0.1")
    val registration = harness.found(service)
    val delivered = mutableListOf<List<String>>()
    val callbacks =
      listOf<(NsdManager.ServiceInfoCallback) -> Unit>(
        { it.onServiceUpdated(service) },
        { it.onServiceLost() },
        { it.onServiceUpdated(modernService("127.0.0.2")) },
        { it.onServiceLost() },
      ).map { event ->
        registration.enqueue {
          event(this)
          synchronized(delivered) {
            delivered.add(
              harness.discovery.gateways.value
                .map { it.host },
            )
          }
        }
      }
    shadowOf(Looper.getMainLooper()).idle()
    callbacks.forEach { it.get(5, TimeUnit.SECONDS) }

    assertEquals(listOf(listOf("127.0.0.1"), emptyList(), listOf("127.0.0.2"), emptyList()), delivered)
    assertTrue(
      harness.discovery.gateways.value
        .isEmpty(),
    )
  }

  @Test
  @Config(sdk = [33])
  fun discoveredGatewayPreservesLegacyAndroidHost() {
    val harness = legacyDiscovery()
    val service = legacyService("Gateway")
    harness.listener.onServiceFound(service)
    harness.resolvers(service).single().onServiceResolved(service)

    assertEquals("127.0.0.1", harness.discovery.discoveredHost())
  }

  @Test
  @Config(sdk = [33])
  fun legacyDiscoveryResolvesServicesThroughOnePlatformSlot() {
    val harness = legacyDiscovery()
    val services = listOf(legacyService("First"), legacyService("Second"), legacyService("Third"))
    services.forEach(harness.listener::onServiceFound)

    assertEquals(listOf(1, 0, 0), services.map { harness.resolvers(it).size })
    harness.resolvers(services[0]).single().onServiceResolved(services[0])
    assertEquals(listOf(1, 1, 0), services.map { harness.resolvers(it).size })
    harness.resolvers(services[1]).single().onServiceResolved(services[1])
    harness.resolvers(services[2]).single().onServiceResolved(services[2])

    assertEquals(
      services.map { it.serviceName },
      harness.discovery.gateways.value
        .map { it.name },
    )
  }

  @Test
  @Config(sdk = [33])
  fun legacyDiscoveryAdvancesAfterResolutionFailure() {
    val harness = legacyDiscovery()
    val first = legacyService("First")
    val second = legacyService("Second")
    harness.listener.onServiceFound(first)
    harness.listener.onServiceFound(second)
    assertTrue(harness.resolvers(second).isEmpty())

    harness.resolvers(first).single().onResolveFailed(first, NsdManager.FAILURE_INTERNAL_ERROR)
    harness.resolvers(second).single().onServiceResolved(second)

    assertEquals(
      listOf("Second"),
      harness.discovery.gateways.value
        .map { it.name },
    )
  }

  @Test
  @Config(sdk = [33])
  fun legacyDiscoverySkipsLostQueuedServices() {
    val harness = legacyDiscovery()
    val first = legacyService("First")
    val lost = legacyService("Lost")
    val last = legacyService("Last")
    listOf(first, lost, last).forEach(harness.listener::onServiceFound)
    harness.listener.onServiceLost(lost)
    assertTrue(harness.resolvers(lost).isEmpty())
    assertTrue(harness.resolvers(last).isEmpty())

    harness.resolvers(first).single().onServiceResolved(first)
    harness.resolvers(last).single().onServiceResolved(last)

    assertTrue(harness.resolvers(lost).isEmpty())
    assertEquals(
      listOf("First", "Last"),
      harness.discovery.gateways.value
        .map { it.name },
    )
  }

  @Test
  @Config(sdk = [33])
  fun legacyDiscoveryKeepsLostActiveSlotUntilItsTerminalCallback() {
    val harness = legacyDiscovery()
    val old = legacyService("Gateway", port = 18789)
    val replacement = legacyService("Gateway", port = 18790)
    harness.listener.onServiceFound(old)
    val oldResolver = harness.resolvers(old).single()
    harness.listener.onServiceLost(old)
    harness.listener.onServiceFound(replacement)

    assertEquals(1, harness.resolvers(replacement).size)
    oldResolver.onServiceResolved(old)
    assertTrue(
      harness.discovery.gateways.value
        .isEmpty(),
    )
    // The shadow retains completed listeners under the same name/type: these are cumulative registrations.
    assertEquals(2, harness.resolvers(replacement).size)
    harness.resolvers(replacement)[1].onServiceResolved(replacement)

    assertEquals(
      18790,
      harness.discovery.gateways.value
        .single()
        .port,
    )
  }

  @Test
  @Config(sdk = [33])
  fun legacyDiscoveryDoesNotReleasePlatformSlotWhenCoroutineScopeIsCancelled() {
    val harness = legacyDiscovery()
    val first = legacyService("First")
    val second = legacyService("Second")
    harness.listener.onServiceFound(first)
    harness.listener.onServiceFound(second)

    scope.cancel()
    assertTrue(harness.resolvers(second).isEmpty())
    harness.resolvers(first).single().onResolveFailed(first, NsdManager.FAILURE_INTERNAL_ERROR)
    harness.resolvers(second).single().onServiceResolved(second)

    assertEquals(
      listOf("Second"),
      harness.discovery.gateways.value
        .map { it.name },
    )
  }

  @Test
  @Config(sdk = [33], shadows = [RejectingNsdResolveShadow::class])
  fun legacyDiscoveryDrainsSynchronousRejectionsBeforeResumingCallbacks() {
    val harness = legacyDiscovery()
    val first = legacyService("First")
    val next = legacyService("Next")
    val tail = legacyService("Tail")
    harness.listener.onServiceFound(first)
    repeat(4096) { harness.listener.onServiceFound(legacyService("Rejected $it")) }
    harness.listener.onServiceFound(next)
    harness.listener.onServiceFound(tail)
    val firstResolver = harness.resolvers(first).single()
    assertTrue(harness.resolvers(next).isEmpty())
    assertTrue(harness.resolvers(tail).isEmpty())

    val nsd = harness.nsd as RejectingNsdResolveShadow
    nsd.failuresRemaining = 4096
    firstResolver.onServiceResolved(first)

    assertEquals(0, nsd.failuresRemaining)
    assertEquals(1, harness.resolvers(next).size)
    assertTrue(harness.resolvers(tail).isEmpty())
    harness.resolvers(next).single().onServiceResolved(next)
    harness.resolvers(tail).single().onServiceResolved(tail)
    assertEquals(
      listOf("First", "Next", "Tail"),
      harness.discovery.gateways.value
        .map { it.name },
    )
  }

  private fun discoverGateway(vararg addresses: InetAddress): GatewayDiscovery =
    discoverGateway(
      NsdServiceInfo().apply {
        serviceName = "Gateway"
        serviceType = "_openclaw-gw._tcp."
        port = 18789
        hostAddresses = addresses.toList()
      },
    )

  private fun legacyDiscovery(): LegacyDiscoveryHarness {
    val context = RuntimeEnvironment.getApplication()
    val nsd = shadowOf(context.getSystemService(NsdManager::class.java))
    val discovery = GatewayDiscovery(context, scope)
    return LegacyDiscoveryHarness(discovery, nsd.getDiscoveryListeners("_openclaw-gw._tcp.")!!.single(), nsd)
  }

  private fun legacyService(
    name: String,
    port: Int = 18789,
  ): NsdServiceInfo =
    NsdServiceInfo().apply {
      serviceName = name
      serviceType = "_openclaw-gw._tcp."
      this.port = port
      @Suppress("DEPRECATION")
      host = InetAddress.getByName("127.0.0.1")
    }

  private fun modernDiscovery(): ModernDiscoveryHarness {
    val context = RuntimeEnvironment.getApplication()
    val nsd = shadowOf(context.getSystemService(NsdManager::class.java)) as ServiceInfoNsdShadow
    val discovery = GatewayDiscovery(context, scope)
    return ModernDiscoveryHarness(discovery, nsd.getDiscoveryListeners("_openclaw-gw._tcp.")!!.single(), nsd)
  }

  private fun modernService(host: String): NsdServiceInfo =
    NsdServiceInfo().apply {
      serviceName = "Gateway"
      serviceType = "_openclaw-gw._tcp."
      port = 18789
      hostAddresses = listOf(InetAddress.getByName(host))
    }

  private fun discoverGateway(service: NsdServiceInfo): GatewayDiscovery {
    val harness = modernDiscovery()
    harness.found(service).deliver { onServiceUpdated(service) }
    return harness.discovery
  }

  private fun GatewayDiscovery.discoveredHost(): String {
    val endpoints = gateways.value
    return endpoints.single().host
  }

  private fun scopedIpv6(): Inet6Address =
    Inet6Address.getByAddress(
      null,
      byteArrayOf(0xfe.toByte(), 0x80.toByte(), 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1),
      3,
    )
}

/** Fixed OS packets exercise the production DNS parser; callback scheduling is outside this contract. */
@Implements(DnsResolver::class)
class WideAreaPacketDnsShadow {
  companion object {
    private var instance: DnsResolver? = null

    @JvmStatic
    @Implementation
    fun getInstance(): DnsResolver = instance ?: Shadow.newInstanceOf(DnsResolver::class.java).also { instance = it }

    @JvmStatic
    @Resetter
    fun reset() {
      instance = null
    }
  }

  val queries = CopyOnWriteArrayList<Pair<String, Int>>()

  @Implementation
  fun rawQuery(
    network: Network?,
    query: ByteArray,
    flags: Int,
    executor: Executor,
    cancellationSignal: CancellationSignal?,
    callback: DnsResolver.Callback<in ByteArray>,
  ) {
    val request = Message(query)
    val question = request.question
    queries.add(question.name.toString() to question.type)
    val instance = Name.fromString("Desk._openclaw-gw._tcp.example.test.")
    val host = Name.fromString("desk.example.test.")
    val response =
      Message(request.header.id).apply {
        header.setFlag(Flags.QR.toInt())
        addRecord(question, Section.QUESTION)
        when (question.type) {
          Type.PTR -> {
            addRecord(PTRRecord(Name.fromString("_openclaw-gw._tcp.example.test."), DClass.IN, 60, instance), Section.ANSWER)
          }

          Type.SRV -> {
            addRecord(SRVRecord(instance, DClass.IN, 60, 0, 0, 18789, host), Section.ANSWER)
            addRecord(ARecord(host, DClass.IN, 60, byteArrayOf(192.toByte(), 0, 2, 20)), Section.ADDITIONAL)
          }

          Type.TXT -> {
            addRecord(TXTRecord(instance, DClass.IN, 60, "displayName=Study Gateway"), Section.ANSWER)
          }

          else -> {
            throw AssertionError("Unexpected wide-area DNS question: $question")
          }
        }
      }
    callback.onAnswer(response.toWire(), Rcode.NOERROR)
  }
}

/** Injects only synchronous SDK rejection; normal NSD bookkeeping stays in the pinned platform shadow. */
@Implements(NsdManager::class)
class RejectingNsdResolveShadow : ShadowNsdManager() {
  var failuresRemaining = 0

  @Implementation
  override fun resolveService(
    serviceInfo: NsdServiceInfo,
    listener: NsdManager.ResolveListener,
  ) {
    if (failuresRemaining > 0) {
      failuresRemaining--
      throw IllegalStateException("NSD service rejected resolution")
    }
    super.resolveService(serviceInfo, listener)
  }
}

private data class LegacyDiscoveryHarness(
  val discovery: GatewayDiscovery,
  val listener: NsdManager.DiscoveryListener,
  val nsd: ShadowNsdManager,
) {
  fun resolvers(service: NsdServiceInfo): List<NsdManager.ResolveListener> = nsd.getResolveListeners(service).orEmpty()
}

private const val NSD_SERVICE_INFO_CALLBACK = "android.net.nsd.NsdManager\$ServiceInfoCallback"

/** Controls API 34 callback scheduling while retaining the platform shadow's legacy bookkeeping. */
@Implements(NsdManager::class)
class ServiceInfoNsdShadow : ShadowNsdManager() {
  val registrations = mutableListOf<ServiceInfoRegistration>()

  @Implementation(minSdk = 34)
  override fun registerServiceInfoCallback(
    serviceInfo: NsdServiceInfo,
    executor: Executor,
    @ClassName(NSD_SERVICE_INFO_CALLBACK) callbackObject: Any,
  ) {
    require(callbackObject is NsdManager.ServiceInfoCallback)
    registrations.add(ServiceInfoRegistration(executor, callbackObject))
  }

  @Implementation(minSdk = 34)
  override fun unregisterServiceInfoCallback(@ClassName(NSD_SERVICE_INFO_CALLBACK) callbackObject: Any) {
    // Like NsdManager, unregister does not cancel listener lambdas already captured for delivery.
  }
}

class ServiceInfoRegistration(
  private val executor: Executor,
  private val callback: NsdManager.ServiceInfoCallback,
) {
  fun enqueue(event: NsdManager.ServiceInfoCallback.() -> Unit): CompletableFuture<Void> = CompletableFuture.runAsync({ callback.event() }, executor)

  fun deliver(event: NsdManager.ServiceInfoCallback.() -> Unit) {
    val completion = enqueue(event)
    shadowOf(Looper.getMainLooper()).idle()
    completion.get(5, TimeUnit.SECONDS)
  }
}

private data class ModernDiscoveryHarness(
  val discovery: GatewayDiscovery,
  val listener: NsdManager.DiscoveryListener,
  val nsd: ServiceInfoNsdShadow,
) {
  fun found(service: NsdServiceInfo): ServiceInfoRegistration {
    listener.onServiceFound(service)
    return nsd.registrations.last()
  }
}
