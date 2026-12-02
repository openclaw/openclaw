package ai.openclaw.app.ui.chat

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

// The Control UI, iOS and macOS run the same cases, so every platform shortens the same names.
class ModelCompactNameTest {
  private val cases =
    Json.parseToJsonElement(
      generateSequence(File(checkNotNull(System.getProperty("user.dir"))).absoluteFile) { it.parentFile }
        .map { it.resolve("apps/shared/OpenClawKit/Tests/OpenClawKitTests/Fixtures/model-compact-names.json") }
        .first { it.isFile }
        .readText(),
    ).jsonObject

  private fun JsonElement.input(): ModelNameInput {
    val item = jsonObject
    return ModelNameInput(item.text("name"), item.text("modelId"), item["maker"]?.jsonPrimitive?.contentOrNull)
  }

  private fun JsonObject.text(key: String) = getValue(key).jsonPrimitive.content

  @Test
  fun `each name compacts as the shared cases say`() {
    cases.getValue("names").jsonArray.forEach { case ->
      val input = case.input()
      assertEquals(
        "${input.name} beside ${input.maker}",
        case.jsonObject.text("expected"),
        compactModelName(input.name, input.modelId, input.maker),
      )
    }
  }

  @Test
  fun `choices shown together stay apart as the shared cases say`() {
    cases.getValue("sets").jsonArray.forEach { case ->
      val set = case.jsonObject
      assertEquals(
        set.text("about"),
        set.getValue("expected").jsonArray.map { it.jsonPrimitive.content },
        compactModelNames(set.getValue("items").jsonArray.map { it.input() }),
      )
    }
  }
}
