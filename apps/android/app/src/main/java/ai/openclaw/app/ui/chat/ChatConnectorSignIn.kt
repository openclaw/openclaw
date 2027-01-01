package ai.openclaw.app.ui.chat

import ai.openclaw.app.R
import ai.openclaw.app.chat.ChatConnector
import ai.openclaw.app.chat.ChatConnectorSignInRequest
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawSheet
import ai.openclaw.app.ui.design.ClawTheme
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.unit.dp

/** Names the service and its site before the browser opens. The person asks again after signing in; nothing reruns by itself. */
@Composable
internal fun ChatConnectorSignInCard(
  request: ChatConnectorSignInRequest,
  modifier: Modifier = Modifier,
) {
  var confirming by remember(request) { mutableStateOf(false) }
  val uriHandler = LocalUriHandler.current
  val connector = ChatConnector(request.serverName, allowedByDefault = true, tools = emptyList(), needsSignIn = true)
  val service = connector.title
  Column(modifier.fillMaxWidth().background(ClawTheme.colors.surface, RoundedCornerShape(20.dp)).padding(16.dp)) {
    ClawRow(service, detail = nativeString("Sign in to use its tools in this chat."), icon = ImageVector.vectorResource(connector.symbol))
    ClawSecondaryButton(nativeString("Sign in"), { confirming = true }, Modifier.align(Alignment.End).padding(top = 4.dp))
  }
  if (confirming) {
    ClawSheet(
      title = nativeString("Sign in to \$name", service),
      onDismissRequest = { confirming = false },
      footer = {
        ClawPrimaryButton(
          nativeString("Continue to \$name", service),
          {
            confirming = false
            uriHandler.openUri(request.authorizationUrl)
          },
        )
      },
    ) {
      ClawRow(
        request.domain,
        detail = nativeString("Opens in your browser. If this connection is shared, other people with access can use the account you connect. Signing in doesn’t approve any command."),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_account_circle),
        horizontalPadding = 16.dp,
      )
    }
  }
}
