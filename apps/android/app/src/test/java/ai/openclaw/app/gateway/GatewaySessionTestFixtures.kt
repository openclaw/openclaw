package ai.openclaw.app.gateway

import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse

internal fun gatewayWebSocketUpgrade(
  challenge: () -> String,
  onText: (WebSocket, String) -> Unit,
): MockResponse =
  MockResponse().withWebSocketUpgrade(
    object : WebSocketListener() {
      override fun onOpen(
        webSocket: WebSocket,
        response: Response,
      ) {
        webSocket.send(challenge())
      }

      override fun onMessage(
        webSocket: WebSocket,
        text: String,
      ) = onText(webSocket, text)
    },
  )

internal fun gatewayTestConnectOptions(
  role: String,
  scopes: List<String>,
  client: GatewayClientInfo,
): GatewayConnectOptions =
  GatewayConnectOptions(
    role = role,
    scopes = scopes,
    caps = emptyList(),
    commands = emptyList(),
    permissions = emptyMap(),
    client = client,
  )

internal class EmptyGatewayTestAuthStore : DeviceAuthTokenStore {
  override fun loadEntry(
    gatewayId: String,
    deviceId: String,
    role: String,
  ): DeviceAuthEntry? = null

  override fun saveToken(
    gatewayId: String,
    deviceId: String,
    role: String,
    token: String,
    scopes: List<String>,
    replacesStoredToken: String?,
  ) = true

  override fun clearToken(
    gatewayId: String,
    deviceId: String,
    role: String,
    onlyIfToken: String?,
  ) = Unit
}
