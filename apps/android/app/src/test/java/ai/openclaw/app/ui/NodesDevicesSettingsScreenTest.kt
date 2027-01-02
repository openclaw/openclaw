package ai.openclaw.app.ui

import ai.openclaw.app.GatewayPendingDeviceSummary
import org.junit.Assert.assertEquals
import org.junit.Test

class NodesDevicesSettingsScreenTest {
  @Test
  fun approvalIdentityIncludesGatewayPairingFields() {
    val lines =
      pendingDeviceIdentityLines(
        GatewayPendingDeviceSummary(
          requestId = "request-1",
          deviceId = "device-1",
          publicKey = "public-key-1",
          displayName = "Pixel",
          platform = "android",
          deviceFamily = "phone",
          clientId = "openclaw-android",
          clientMode = "ui",
          browserOrigin = "https://gateway.example",
          remoteIp = "192.0.2.10",
          roles = listOf("operator"),
          scopes = listOf("operator.read", "operator.pairing"),
          requestedAtMs = 123L,
          repair = false,
        ),
      ).toMap()

    assertEquals("device-1", lines["Device ID"])
    assertEquals("public-key-1", lines["Public key"])
    assertEquals("OpenClaw for Android", lines["Client"])
    assertEquals("https://gateway.example", lines["Origin"])
    assertEquals("192.0.2.10", lines["Remote IP"])
  }

  @Test
  fun approvalIdentityStripsLineAndBidiSpoofingAndBoundsLength() {
    assertEquals(
      "Pixel Device ID: fake",
      pairingIdentityForDisplay("Pixel\n\u202EDevice ID: fake"),
    )
    assertEquals("abc…", pairingIdentityForDisplay("abcdef", maxCodePoints = 4))
    assertEquals("…", pairingIdentityForDisplay("\u202E\n"))
  }
}
