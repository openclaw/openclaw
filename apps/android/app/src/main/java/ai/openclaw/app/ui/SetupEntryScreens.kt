package ai.openclaw.app.ui

import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.nativeText
import ai.openclaw.app.ui.design.ClawIconBadge
import ai.openclaw.app.ui.design.ClawPanel
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawScaffold
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawTextField
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import ai.openclaw.app.ui.design.OpenClawMascot
import android.widget.Toast
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Link
import androidx.compose.material.icons.filled.QrCode2
import androidx.compose.material.icons.filled.Security
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.google.mlkit.vision.barcode.BarcodeScanner

@Composable
internal fun WelcomeScreen(
  mascotMood: MascotMood,
  onConnect: () -> Unit,
  modifier: Modifier = Modifier,
) {
  OnboardingIntroScreen(
    title = nativeString("Welcome to OpenClaw"),
    subtitle = nativeString("Turn this device into a secure OpenClaw node for chat, voice, camera, and device tools."),
    mark = { WelcomeLogo(mood = mascotMood, announceLogo = true) },
    modifier = modifier,
    actions = {
      ClawPrimaryButton(text = nativeString("Continue"), onClick = onConnect, modifier = Modifier.onboardingActionButton())
    },
  ) {
    WelcomeChecklist()
    Spacer(modifier = Modifier.height(16.dp))
    SecurityNotice()
  }
}

@Composable
internal fun WelcomeLogo(
  mood: MascotMood,
  // Only the welcome hero announces the logo; status/error reuses are
  // decorative and must stay silent for TalkBack.
  announceLogo: Boolean = false,
) {
  Surface(
    modifier = Modifier.size(OnboardingHeroMarkSize),
    shape = CircleShape,
    color = ClawTheme.colors.surfaceRaised,
    contentColor = Color.Unspecified,
    border = BorderStroke(1.dp, ClawTheme.colors.border),
  ) {
    Box(modifier = Modifier.fillMaxSize().padding(12.dp), contentAlignment = Alignment.Center) {
      OpenClawMascot(
        contentDescription = if (announceLogo) nativeString("OpenClaw logo") else null,
        modifier = Modifier.fillMaxSize(),
        mood = mood,
      )
    }
  }
}

@Composable
private fun OnboardingIntroScreen(
  title: String,
  subtitle: String,
  mark: @Composable () -> Unit,
  modifier: Modifier,
  onBack: (() -> Unit)? = null,
  actions: @Composable ColumnScope.() -> Unit,
  content: @Composable ColumnScope.() -> Unit,
) {
  ClawScaffold(modifier = modifier, contentPadding = onboardingContentPadding()) {
    Column(modifier = Modifier.fillMaxSize()) {
      if (onBack != null) OnboardingHeader(title = nativeText(""), onBack = onBack)
      // Keep actions outside the scroller so font scaling cannot push them out of reach.
      Column(
        modifier = Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        Spacer(modifier = Modifier.height(if (onBack == null) OnboardingHeroTopOffset else OnboardingHeroTopOffsetAfterHeader))
        Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.CenterHorizontally) {
          mark()
          Spacer(modifier = Modifier.height(26.dp))
          Text(
            text = title,
            style = ClawTheme.type.display.copy(fontSize = 31.sp, lineHeight = 36.sp, fontWeight = FontWeight.Bold),
            color = ClawTheme.colors.text,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth(),
          )
          Spacer(modifier = Modifier.height(10.dp))
          Text(
            text = subtitle,
            style = ClawTheme.type.body,
            color = ClawTheme.colors.textMuted,
            textAlign = TextAlign.Center,
            modifier = Modifier.fillMaxWidth(),
          )
        }
        Spacer(modifier = Modifier.height(24.dp))
        content()
        Spacer(modifier = Modifier.height(24.dp))
      }
      OnboardingActions(content = actions)
    }
  }
}

@Composable
private fun WelcomeChecklist() {
  ClawPanel(contentPadding = PaddingValues(18.dp), color = ClawTheme.colors.surfaceRaised) {
    Column(verticalArrangement = Arrangement.spacedBy(13.dp)) {
      WelcomeChecklistRow(icon = Icons.Default.Link, text = nativeString("Connect to your Gateway"))
      WelcomeChecklistRow(icon = Icons.Default.Security, text = nativeString("Choose device permissions"))
      WelcomeChecklistRow(icon = Icons.Default.CheckCircle, text = nativeString("Use OpenClaw from your phone"))
    }
  }
}

@Composable
private fun WelcomeChecklistRow(
  icon: ImageVector,
  text: String,
) {
  Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
    Icon(imageVector = icon, contentDescription = null, modifier = Modifier.size(18.dp), tint = ClawTheme.colors.text)
    Text(text = text, style = ClawTheme.type.section, color = ClawTheme.colors.text)
  }
}

@Composable
private fun SecurityNotice() {
  ClawPanel(contentPadding = PaddingValues(18.dp), color = ClawTheme.colors.surfaceRaised) {
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.Top) {
      Icon(imageVector = Icons.Default.ErrorOutline, contentDescription = null, modifier = Modifier.size(24.dp), tint = ClawTheme.colors.warning)
      Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(text = nativeString("Security notice"), style = ClawTheme.type.section, color = ClawTheme.colors.text)
        Text(
          text = nativeString("The connected OpenClaw agent can use device capabilities you enable. Continue only if you trust the Gateway and agent you connect to."),
          style = ClawTheme.type.body,
          color = ClawTheme.colors.textMuted,
        )
      }
    }
  }
}

@Composable
internal fun GatewaySetupScreen(
  onBack: () -> Unit,
  onSetupCode: () -> Unit,
  onManualSetup: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  val uriHandler = LocalUriHandler.current
  OnboardingIntroScreen(
    title = nativeString("Connect Gateway"),
    subtitle = nativeString("Scan a QR code or use the setup code from your OpenClaw Gateway."),
    mark = { ClawIconBadge(Icons.Default.QrCode2, size = OnboardingHeroMarkSize, iconSize = 40.dp, color = ClawTheme.colors.surfaceRaised) },
    modifier = modifier,
    onBack = onBack,
    actions = {
      ClawPrimaryButton(
        text = nativeString("Scan QR or setup code"),
        icon = Icons.Default.QrCode2,
        onClick = onSetupCode,
        modifier = Modifier.onboardingActionButton(),
      )
      ClawSecondaryButton(
        text = nativeString("Set up manually"),
        icon = Icons.Default.Link,
        onClick = onManualSetup,
        modifier = Modifier.onboardingActionButton(),
      )
    },
  ) {
    GatewayPrerequisites(
      onOpenSetupGuide = {
        runCatching {
          uriHandler.openUri(ANDROID_SETUP_GUIDE_URL)
        }.onFailure {
          Toast.makeText(context, nativeString("Could not open setup guide."), Toast.LENGTH_SHORT).show()
        }
      },
    )
  }
}

@Composable
private fun GatewayPrerequisites(onOpenSetupGuide: () -> Unit) {
  Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
    Text(
      text = nativeString("Before you start"),
      style = ClawTheme.type.label,
      color = ClawTheme.colors.text,
      modifier = Modifier.fillMaxWidth(),
    )
    GatewayPrerequisiteRow(
      title = nativeString("Access to the Gateway device"),
      body = nativeString("Have a terminal open on the device running OpenClaw."),
    )
    GatewayPrerequisiteRow(
      title = nativeString("Phone can reach the Gateway"),
      body = nativeString("Use the same network, or a secure remote Gateway URL."),
    )
    Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
      TextButton(onClick = onOpenSetupGuide) {
        Icon(imageVector = Icons.Default.Link, contentDescription = null, modifier = Modifier.size(16.dp))
        Spacer(modifier = Modifier.width(7.dp))
        Text(text = nativeString("Android setup guide"), style = ClawTheme.type.label)
      }
    }
  }
}

@Composable
private fun GatewayPrerequisiteRow(
  title: String,
  body: String,
) {
  Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically) {
    Box(modifier = Modifier.size(10.dp).background(ClawTheme.colors.primary, CircleShape))
    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
      Text(text = title, style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.text)
      Text(text = body, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
  }
}

@Composable
internal fun SetupCodeInstructionsScreen(
  scannerActive: Boolean,
  cameraPermissionGranted: Boolean,
  scanner: BarcodeScanner,
  onBack: () -> Unit,
  onScan: () -> Unit,
  onRequestCameraPermission: () -> Unit,
  onCodeScanned: (String) -> Unit,
  onCameraError: () -> Unit,
  onCloseScanner: () -> Unit,
  onChooseFromGallery: () -> Unit,
  onEnterSetupCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ClawScaffold(modifier = modifier, contentPadding = onboardingContentPadding()) {
    Column(modifier = Modifier.fillMaxSize().imePadding(), verticalArrangement = Arrangement.SpaceBetween) {
      LazyColumn(
        modifier = Modifier.weight(1f),
        contentPadding = PaddingValues(bottom = 18.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
      ) {
        item {
          OnboardingHeader(title = nativeText("Setup Gateway"), onBack = onBack)
        }
        item {
          Column(modifier = Modifier.fillMaxWidth().padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(18.dp)) {
            SetupInstruction(
              step = nativeString("Step 1"),
              title = nativeString("Start your Gateway."),
              body = "openclaw gateway",
            )
            SetupInstruction(
              step = nativeString("Step 2"),
              title = nativeString("Generate a QR code."),
              body = "openclaw qr",
            )
          }
        }
        item {
          Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            SetupQrScanner(
              scannerActive = scannerActive,
              cameraPermissionGranted = cameraPermissionGranted,
              scanner = scanner,
              onClick = onScan,
              onClose = onCloseScanner,
              onRequestCameraPermission = onRequestCameraPermission,
              onCodeScanned = onCodeScanned,
              onCameraError = onCameraError,
              modifier = Modifier.widthIn(max = OnboardingScannerMaxWidth),
            )
          }
        }
      }
      OnboardingActions {
        ClawSecondaryButton(
          text = nativeString("Choose from gallery"),
          icon = Icons.Default.Image,
          onClick = onChooseFromGallery,
          modifier = Modifier.onboardingActionButton(),
        )
        ClawSecondaryButton(
          text = nativeString("Enter setup code"),
          icon = Icons.Default.QrCode2,
          onClick = onEnterSetupCode,
          modifier = Modifier.onboardingActionButton(),
        )
      }
    }
  }
}

@Composable
internal fun SetupCodeEntryScreen(
  setupCode: String,
  error: String?,
  mascotMood: MascotMood,
  onBack: () -> Unit,
  onSetupCodeChange: (String) -> Unit,
  onUseSetupCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ClawScaffold(modifier = modifier, contentPadding = onboardingContentPadding()) {
    Column(modifier = Modifier.fillMaxSize().imePadding(), verticalArrangement = Arrangement.SpaceBetween) {
      Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        OnboardingHeader(title = nativeText("Enter setup code"), onBack = onBack)
        if (error != null) {
          Box(modifier = Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            WelcomeLogo(mood = mascotMood)
          }
        }
        LabeledField(label = nativeString("Setup code")) {
          ClawTextField(
            value = setupCode,
            onValueChange = onSetupCodeChange,
            placeholder = nativeString("Paste setup code"),
            secret = true,
          )
        }
        error?.let { message ->
          InlineError(title = nativeString("Setup code was not accepted"), body = message)
        }
      }
      OnboardingActions {
        ClawPrimaryButton(text = nativeString("Use setup code"), icon = Icons.Default.QrCode2, onClick = onUseSetupCode, modifier = Modifier.onboardingActionButton())
      }
    }
  }
}

@Composable
private fun SetupInstruction(
  step: String,
  title: String,
  body: String,
) {
  Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
    Text(text = step, style = ClawTheme.type.caption, color = ClawTheme.colors.textSubtle)
    Text(text = title, style = ClawTheme.type.section, color = ClawTheme.colors.text)
    Surface(
      modifier = Modifier.fillMaxWidth().padding(top = 3.dp),
      shape = RoundedCornerShape(ClawTheme.radii.control),
      color = ClawTheme.colors.surfaceRaised,
      border = BorderStroke(1.dp, ClawTheme.colors.border),
    ) {
      Text(text = body, modifier = Modifier.padding(horizontal = 11.dp, vertical = 9.dp), style = ClawTheme.type.mono, color = ClawTheme.colors.text)
    }
  }
}
