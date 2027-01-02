package ai.openclaw.app.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class CronJobManagementPanelTest {
  @Test
  fun deliveryStatusLabelsCoverClosedCodesAndPreserveFutureCodes() {
    val expected =
      mapOf(
        "delivered" to "Delivered",
        "not-delivered" to "Not delivered",
        "unknown" to "Unknown",
        "not-requested" to "Not requested",
        "future-status" to "future-status",
      )

    expected.forEach { (status, label) ->
      assertEquals(label, cronDeliveryStatusLabel(status))
    }
  }
}
