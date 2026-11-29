package com.appgate.brain.verify

import com.appgate.brain.json.*
import com.appgate.brain.model.*
import com.appgate.brain.perception.SpsParser
import com.appgate.brain.engine.VerificationDiagnostics
import org.junit.Assert.*
import org.junit.Test

class TextExpansionVisibilityTest {
    private val action = Action(ActionKind.CLICK, AffordanceRef(Role.EXPAND_TEXT, affordanceId = "expand"),
        expect = listOf(Postcondition.TextExpanded))
    private fun raw(visible: Int, clicked: Boolean = false, pageChars: Int = 724,
                    reason: String = "MEASURED", target: String = "doc:text-1", doc: String = "doc"): JsonObject {
        val sample = Json.obj("control" to "expand", "controlToken" to "doc:control-1", "targetToken" to target,
            "visibleChars" to visible, "totalChars" to 724, "reason" to reason)
        return Json.obj("documentId" to doc, "url" to "https://synthetic.invalid/item/1", "host" to "synthetic.invalid",
            "signals" to Json.obj("detailHint" to true, "textLength" to pageChars),
            "settle" to Json.obj("state" to "IDLE"), "elements" to if (clicked) JsonArray() else
                JsonArray().add(Json.obj("id" to "expand", "tag" to "button", "name" to "Show more")),
            "textExpansion" to Json.obj("document" to doc, "targets" to JsonArray().add(sample),
                "clicked" to if (clicked) sample else null))
    }
    private fun result(before: JsonObject, after: JsonObject) = Verifier.verify(action, SpsParser().parse(before), SpsParser().parse(after))

    @Test fun clippingRemovalVerifiesWithoutAnySampledTextGrowth() {
        assertEquals(VerifyStatus.VERIFIED, result(raw(80), raw(650, clicked = true)).status)
    }
    @Test fun unrelatedPageGrowthCannotVerifyAnUnchangedTarget() {
        assertEquals(VerifyStatus.FAILED, result(raw(80), raw(80, clicked = true, pageChars = 2000)).status)
    }
    @Test fun buttonDisappearanceAloneCannotVerifyExpansion() {
        assertEquals(VerifyStatus.FAILED, result(raw(80), raw(80, clicked = true)).status)
    }
    @Test fun aDifferentTargetOrDocumentCannotVerifyGrowth() {
        for (after in listOf(raw(650, true, target = "doc:text-2"), raw(650, true, doc = "newdoc")))
            assertNotEquals(VerifyStatus.VERIFIED, result(raw(80), after).status)
    }
    @Test fun navigationCannotVerifyExpansionOnAnotherRoute() {
        assertNotEquals(VerifyStatus.VERIFIED, result(raw(80), raw(650, true).put("url", "https://synthetic.invalid/item/2")).status)
    }
    @Test fun missingOrInvalidTargetEvidenceStaysUnconfirmedDespiteGlobalGrowth() {
        val before = raw(80)
        for (after in listOf(raw(0, true, 2000, "TARGET_GONE"), raw(0, true, 2000, "LIMIT"),
            raw(650, true, 2000).also { it.optObject("textExpansion")!!.put("private", "not allowed") })) {
            assertNotEquals(VerifyStatus.VERIFIED, result(before, after).status)
        }
    }
    @Test fun measurementsAreNeverInPlannerSummary() {
        val text = SpsParser().parse(raw(80)).summary().toString()
        assertFalse(text.contains("doc:text")); assertFalse(text.contains("doc:control")); assertFalse(text.contains("visibleChars"))
    }
    @Test fun unavailableMeasurementsProduceOnlyAClosedDiagnosticReason() {
        val before = SpsParser().parse(raw(80))
        val after = SpsParser().parse(raw(0, true, reason = "TARGET_GONE").also {
            it.optObject("textExpansion")!!.optObject("clicked")!!.put("totalChars", 0)
        })
        val verdict = Verifier.verify(action, before, after)
        val observed = VerificationDiagnostics.observed(action, before, after, verdict, 1, false, false)
        assertEquals("TEXT_TARGET_UNAVAILABLE", observed.optString("verification_reason"))
        assertFalse(observed.toString().contains("doc:text")); assertFalse(observed.toString().contains("doc:control"))
    }
}
