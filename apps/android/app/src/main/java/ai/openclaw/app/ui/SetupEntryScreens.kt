package ai.openclaw.app.ui

import ai.openclaw.app.R
import ai.openclaw.app.i18n.nativeString
import ai.openclaw.app.i18n.resolveNativeText
import ai.openclaw.app.ui.design.ClawPlainIconButton
import ai.openclaw.app.ui.design.ClawPrimaryButton
import ai.openclaw.app.ui.design.ClawRow
import ai.openclaw.app.ui.design.ClawRowIcon
import ai.openclaw.app.ui.design.ClawSecondaryButton
import ai.openclaw.app.ui.design.ClawStatus
import ai.openclaw.app.ui.design.ClawStatusStrip
import ai.openclaw.app.ui.design.ClawTextButton
import ai.openclaw.app.ui.design.ClawTheme
import ai.openclaw.app.ui.design.MascotMood
import ai.openclaw.app.ui.design.OpenClawMascot
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathParser
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.vectorResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.min
import androidx.compose.ui.unit.sp

private val clawMark: ImageVector by lazy {
  ImageVector
    .Builder("Claw", 24.dp, 24.dp, 24f, 24f)
    .apply {
      listOf(
        "M3 15.2a5.2 5.2 0 1 0 10.4 0a5.2 5.2 0 1 0-10.4 0Z",
        "M10.2 20C14.5 20.8 19 18.6 22.3 13.2C21 12.9 19.7 12.7 18.4 12.8L17.5 14.6 16 12.9 14.3 14.5 13.5 13 11.5 14.2Z",
        "M5.6 12.2C5.2 5.6 10.4 1.4 15.6 2C19.4 2.6 21.8 5.2 22.6 8.2C20.9 7.7 19.2 7.6 17.6 7.9L16.9 6.3 15.2 8.5C13.6 9.4 12.2 10.9 11.6 12.4L6.8 13Z",
      ).forEach { addPath(pathData = PathParser().parsePathString(it).toNodes(), fill = SolidColor(Color.Black)) }
    }.build()
}

@Composable
internal fun WelcomeScreen(
  onContinue: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = null,
    modifier = modifier,
    centered = true,
    primary = { fill -> ClawPrimaryButton(text = nativeString("Continue"), onClick = onContinue, modifier = fill) },
  ) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
      val paneWidth = maxWidth + 16.dp
      Column(
        Modifier.fillMaxWidth().padding(start = 12.dp, top = 32.dp, end = 12.dp, bottom = 16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
      ) {
        Icon(clawMark, contentDescription = null, modifier = Modifier.size(56.dp), tint = ClawTheme.colors.accent)
        val nameSize = with(LocalDensity.current) { min(38.sp.toDp(), paneWidth * 0.14f).toSp() }
        Text(
          text = "OpenClaw",
          modifier = Modifier.padding(top = 18.dp).semantics { heading() },
          style = ClawTheme.type.display.copy(fontSize = nameSize, lineHeight = 1.16.em, fontWeight = FontWeight.Bold, letterSpacing = (-0.04).em),
          color = ClawTheme.colors.text,
          maxLines = 1,
        )
        Text(
          text = nativeString("Chat, talk and approve actions."),
          modifier = Modifier.padding(top = 12.dp),
          style = ClawTheme.type.body.copy(fontSize = 18.sp, lineHeight = 27.sp),
          color = ClawTheme.colors.textMuted,
          textAlign = TextAlign.Center,
        )
        Column(Modifier.fillMaxWidth().padding(top = (paneWidth * 0.12f).coerceIn(24.dp, 56.dp))) {
          WelcomeFact(R.drawable.ic_symbol_computer, nativeString("Your Gateway"), nativeString("You’ll need the computer running OpenClaw for setup."))
          WelcomeFact(
            R.drawable.ic_symbol_verified_user,
            nativeString("Device access"),
            nativeString("Your agent can use the features you enable. Only connect to a Gateway and agent you trust."),
          )
        }
      }
    }
  }
}

@Composable
private fun WelcomeFact(
  icon: Int,
  title: String,
  body: String,
) {
  Row(Modifier.fillMaxWidth().padding(vertical = 12.dp), horizontalArrangement = Arrangement.spacedBy(16.dp)) {
    ClawRowIcon(ImageVector.vectorResource(icon), Modifier.padding(top = 2.dp))
    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
      Text(title, style = ClawTheme.type.body.copy(fontWeight = FontWeight.SemiBold), color = ClawTheme.colors.text)
      Text(body, style = ClawTheme.type.caption, color = ClawTheme.colors.textMuted)
    }
  }
}

@Composable
internal fun SetupMethodsScreen(
  reading: Boolean,
  onBack: () -> Unit,
  onGuide: () -> Unit,
  onScan: () -> Unit,
  onChooseImage: () -> Unit,
  onEnterCode: () -> Unit,
  onManual: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Connect Gateway"),
    onBack = onBack,
    modifier = modifier,
    maxWidth = 800.dp,
    actions = { ClawPlainIconButton(ImageVector.vectorResource(R.drawable.ic_symbol_help), nativeString("Setup guide"), onGuide) },
  ) {
    BoxWithConstraints(Modifier.fillMaxWidth()) {
      val paneWidth = maxWidth + 16.dp
      val large = connectUsesLargeText()
      val gap = if (large) 16.dp else (paneWidth * 0.09f).coerceIn(16.dp, 40.dp)
      val edge = if (large) 8.dp else 12.dp
      if (paneWidth >= 700.dp) {
        Row(Modifier.fillMaxWidth().padding(vertical = edge), horizontalArrangement = Arrangement.spacedBy(32.dp)) {
          SetupMethodsIntro(Modifier.weight(1f))
          SetupMethodChoices(reading, onScan, onChooseImage, onEnterCode, onManual, Modifier.weight(1f))
        }
      } else {
        Column(Modifier.fillMaxWidth().padding(vertical = edge), verticalArrangement = Arrangement.spacedBy(gap)) {
          SetupMethodsIntro()
          SetupMethodChoices(reading, onScan, onChooseImage, onEnterCode, onManual)
        }
      }
    }
  }
}

@Composable
private fun SetupMethodsIntro(modifier: Modifier = Modifier) {
  Column(modifier.fillMaxWidth()) {
    Text(nativeString("On your computer"), Modifier.padding(horizontal = 12.dp).semantics { heading() }, style = connectTitleStyle(), color = ClawTheme.colors.text)
    Text(
      nativeString("Run this in a terminal to show the setup code."),
      Modifier.padding(start = 12.dp, top = 8.dp, end = 12.dp, bottom = 18.dp),
      style = ClawTheme.type.body,
      color = ClawTheme.colors.textMuted,
    )
    ConnectCommand("openclaw qr")
  }
}

@Composable
private fun SetupMethodChoices(
  reading: Boolean,
  onScan: () -> Unit,
  onChooseImage: () -> Unit,
  onEnterCode: () -> Unit,
  onManual: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Column(modifier.fillMaxWidth()) {
    ClawPrimaryButton(
      text = if (reading) nativeString("Reading code") else nativeString("Scan QR code"),
      onClick = onScan,
      modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
      icon = ImageVector.vectorResource(R.drawable.ic_symbol_qr_code_scanner),
      enabled = !reading,
      loading = reading,
    )
    SetupCodeAlternatives(onChooseImage, onEnterCode)
    HorizontalDivider(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), color = ClawTheme.colors.border)
    ClawRow(nativeString("Set up manually"), icon = ImageVector.vectorResource(R.drawable.ic_symbol_tune), onClick = onManual)
  }
}

@Composable
internal fun SetupGuideScreen(
  onBack: () -> Unit,
  onScan: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Setup guide"),
    onBack = onBack,
    modifier = modifier,
    primary = { fill ->
      ClawPrimaryButton(text = nativeString("Scan QR code"), onClick = onScan, modifier = fill, icon = ImageVector.vectorResource(R.drawable.ic_symbol_qr_code_scanner))
    },
  ) {
    ConnectNote(nativeString("Use the computer running OpenClaw. Connect your phone to the same network or use a secure remote address."))
    ConnectLabel(nativeString("Start the Gateway"))
    ConnectCommand("openclaw gateway")
    ConnectLabel(nativeString("Show the QR code in a second terminal"))
    ConnectCommand("openclaw qr")
    ConnectNote(nativeString("Keep the code private. Scan it on this phone, then approve the request on your computer."))
  }
}

@Composable
internal fun SetupCodeScreen(
  code: String,
  rejection: SetupCodeRejection?,
  onBack: () -> Unit,
  onCodeChange: (String) -> Unit,
  onPaste: () -> Unit,
  onContinue: () -> Unit,
  onGetNewCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(
    title = nativeString("Setup code"),
    onBack = onBack,
    modifier = modifier,
    primary = { fill ->
      if (code.isBlank() || rejection != null) {
        ClawSecondaryButton(text = nativeString("Continue"), onClick = onContinue, modifier = fill, enabled = false)
      } else {
        ClawPrimaryButton(text = nativeString("Continue"), onClick = onContinue, modifier = fill)
      }
    },
  ) {
    ConnectField(label = nativeString("Text below the QR code"), value = code, onValueChange = onCodeChange, secret = true, modifier = Modifier.testTag("setup-code"))
    FlowRow {
      ClawTextButton(text = nativeString("Paste"), onClick = onPaste, icon = ImageVector.vectorResource(R.drawable.ic_symbol_content_paste))
      if (rejection != null) ClawTextButton(text = nativeString("Get new code"), onClick = onGetNewCode)
    }
    rejection?.let {
      ClawStatusStrip(
        text = (it.text ?: setupCodeNotAccepted).resolveNativeText(),
        modifier = SettingsMargin(top = 4.dp, bottom = 4.dp).then(Modifier.padding(horizontal = 8.dp)),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_error),
        status = ClawStatus.Danger,
      )
    }
  }
}

/** The Gateway cannot say whether a code expired, was used or came from another Gateway, so this does not either. */
@Composable
internal fun SetupCodeRefusedScreen(
  gatewayName: String,
  report: String,
  onBack: () -> Unit,
  onScan: () -> Unit,
  onEnterCode: () -> Unit,
  modifier: Modifier = Modifier,
) {
  ConnectPage(title = nativeString("Connection issue"), onBack = onBack, modifier = modifier) {
    ConnectHeading(
      ImageVector.vectorResource(R.drawable.ic_symbol_schedule),
      nativeString("Setup code not accepted"),
      nativeString("Run this on the computer running \$gatewayName to get a new code.", gatewayName),
    )
    ConnectCommand("openclaw qr")
    Column(SettingsMargin(top = 20.dp).then(Modifier.fillMaxWidth())) {
      ClawPrimaryButton(
        text = nativeString("Scan new code"),
        onClick = onScan,
        modifier = Modifier.fillMaxWidth().padding(start = 12.dp, end = 12.dp, bottom = 12.dp),
        icon = ImageVector.vectorResource(R.drawable.ic_symbol_qr_code_scanner),
      )
      EnterSetupCodeRow(onEnterCode)
    }
    ConnectDetails(summary = nativeString("The code may have expired or been generated for another Gateway."), report = report)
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
