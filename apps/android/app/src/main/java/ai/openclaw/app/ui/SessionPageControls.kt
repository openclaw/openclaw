package ai.openclaw.app.ui

import ai.openclaw.app.GatewayConnectionDisplay
import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.ui.design.ClawSpinner
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.clawFocusRing
import androidx.annotation.DrawableRes
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.dropShadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.shadow.Shadow
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp

internal fun Modifier.floatingShadow(shape: Shape): Modifier = dropShadow(shape, Shadow(radius = 6.dp, color = Color.Black.copy(alpha = 0.133f), offset = DpOffset(0.dp, 1.dp)))

@Composable
internal fun FloatingIconButton(
  @DrawableRes icon: Int,
  contentDescription: String,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val interactionSource = remember { MutableInteractionSource() }
  Surface(
    onClick = onClick,
    modifier =
      modifier
        .size(ClawTheme.spacing.touchTarget)
        .floatingShadow(CircleShape)
        .clawFocusRing(interactionSource, CircleShape)
        .semantics { role = Role.Button },
    shape = CircleShape,
    color = ClawTheme.colors.surfaceRaised,
    contentColor = ClawTheme.colors.text,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
    interactionSource = interactionSource,
  ) {
    Box(contentAlignment = Alignment.Center) {
      Icon(ImageVector.vectorResource(icon), contentDescription, Modifier.size(24.dp))
    }
  }
}

@Composable
internal fun NewChatButton(
  creating: Boolean,
  onClick: () -> Unit,
  modifier: Modifier = Modifier,
  floating: Boolean = false,
  horizontalPadding: Dp = if (floating) 18.dp else 20.dp,
  minHeight: Dp = 52.dp,
) {
  val interactionSource = remember { MutableInteractionSource() }
  val shape = if (floating) CircleShape else RoundedCornerShape(ClawTheme.radii.card)
  Surface(
    onClick = onClick,
    enabled = !creating,
    modifier =
      modifier
        .then(if (floating) Modifier.floatingShadow(shape) else Modifier)
        .clawFocusRing(interactionSource, shape)
        .semantics {
          role = Role.Button
          if (creating) stateDescription = nativeString("Loading")
        },
    shape = shape,
    color = if (floating) ClawTheme.colors.surfaceRaised else ClawTheme.colors.accentSoft,
    contentColor = ClawTheme.colors.selectedText,
    border = if (floating) BorderStroke(1.dp, ClawTheme.colors.border) else null,
    interactionSource = interactionSource,
  ) {
    Row(
      modifier = Modifier.heightIn(min = minHeight).padding(horizontal = horizontalPadding, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
      if (creating) {
        ClawSpinner(contentDescription = null, color = ClawTheme.colors.selectedText)
      } else {
        Icon(ImageVector.vectorResource(R.drawable.ic_symbol_edit_square), contentDescription = null, modifier = Modifier.size(20.dp))
      }
      Text(nativeString("New chat"), style = ClawTheme.type.label.copy(fontWeight = FontWeight.Bold), maxLines = 1)
    }
  }
}

internal fun gatewayDeniesAccess(connection: GatewayConnectionDisplay): Boolean = connection.problem?.let { !it.isNetworkFailure && !it.canAutoRetry && (it.pauseReconnect || !it.retryable) } == true

@Composable
internal fun GatewayConnectionStrip(
  connection: GatewayConnectionDisplay,
  onRetry: () -> Unit,
  onOpenGateway: () -> Unit,
) {
  val modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp)
  when {
    gatewayDeniesAccess(connection) -> {
      ClawStatusStrip(
        text = gatewaySummary(connection),
        modifier = modifier,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_lock),
        status = ClawStatus.Warning,
        actionLabel = nativeString("Gateway settings"),
        onAction = onOpenGateway,
      )
    }

    connection.statusText.contains("connecting", ignoreCase = true) -> {
      ClawStatusStrip(nativeString("Reconnecting"), modifier)
    }

    else -> {
      ClawStatusStrip(
        text = nativeString("Offline"),
        modifier = modifier,
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_cloud_off),
        actionLabel = nativeString("Retry"),
        onAction = onRetry,
      )
    }
  }
}
