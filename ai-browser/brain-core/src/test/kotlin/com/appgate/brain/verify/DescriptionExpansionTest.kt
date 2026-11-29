package com.appgate.brain.verify

import com.appgate.brain.engine.VerificationDiagnostics
import com.appgate.brain.json.*
import com.appgate.brain.model.*
import com.appgate.brain.perception.SpsParser
import org.junit.Assert.*
import org.junit.Test

class DescriptionExpansionTest {
    private val action = Action(ActionKind.CLICK, AffordanceRef(Role.EXPAND_TEXT, affordanceId = "a2"),
        expect = listOf(Postcondition.TextExpanded))
    private fun surface(visible: Int, clicked: Boolean, token: Int, id: String = "a2"): SemanticPageState {
        val sample = Json.obj("control" to id, "controlToken" to "doc:control-$token", "targetToken" to "doc:text-1",
            "visibleChars" to visible, "totalChars" to 700, "reason" to "MEASURED")
        val raw = Json.obj("documentId" to "doc", "url" to "https://fixture.invalid/item/1", "host" to "fixture.invalid",
            "signals" to Json.obj("detailHint" to true, "textLength" to 724),
            "settle" to Json.obj("state" to "IDLE"),
            "elements" to JsonArray().add(Json.obj("id" to id, "tag" to "button", "name" to "Show more")),
            "textExpansion" to Json.obj("document" to "doc", "targets" to JsonArray().add(sample),
                "clicked" to if (clicked) sample else null))
        return SpsParser().parse(raw)
    }
    private val before = surface(80, false, 1)
    private val after = surface(650, true, 1)
    private fun verified(first: SemanticPageState = before, last: SemanticPageState = after, click: Action = action) =
        Verifier.verify(click, first, last).verified

    @Test fun onlySettledViewsOfTheSameDetailCanCreditTheClick() {
        assertTrue(verified())
        assertFalse(verified(last = after.copy(settle = Settle.BUSY)))
        assertFalse(verified(first = before.copy(settle = Settle.UNKNOWN)))
        assertFalse(verified(last = after.copy(pageType = PageType.RESULTS)))
        assertFalse(verified(first = before.copy(pageType = PageType.SEARCH)))
        assertFalse(verified(first = before.copy(authWall = true)))
        assertFalse(verified(last = after.copy(challenge = true)))
    }

    @Test fun actualLiveExpanderAndClickedObservationIdentityAreRequired() {
        assertTrue(verified())
        assertFalse(verified(click = action.copy(target = action.target!!.copy(role = Role.GENERIC_BUTTON))))
        assertFalse(verified(first = before.copy(affordances = emptyList())))
        for (other in listOf(before.affordances.single().copy(enabled = false),
            before.affordances.single().copy(role = Role.BUY), before.affordances.single().copy(sameSite = false))) {
            assertFalse(verified(first = before.copy(affordances = listOf(other))))
        }
        assertFalse(verified(last = surface(650, true, 1, "a5")))
        assertFalse(verified(first = surface(80, true, 1)))
        assertFalse(verified(last = surface(650, true, 2)))
    }

    @Test fun aMeasuredExpanderHasOneFreshProcedureAfterALegacyFailure() {
        val steps = listOf(Step(StepKind.CLICK, Role.EXPAND_TEXT, expect = listOf(Postcondition.TextExpanded)))
        val old = before.copy(textExpansion = null)
        val site = SiteModel(before.host)
        fun key(s: SemanticPageState, capability: String = "expand_description") =
            com.appgate.brain.memory.FailedStrategies.key(s, capability, steps)
        val legacy = key(old)
        com.appgate.brain.memory.FailedStrategies.record(site, legacy, false, 100L)
        val restored = SiteModel.fromJson(site.toJson())
        assertFalse(com.appgate.brain.memory.FailedStrategies.allowed(restored, legacy, 200L))
        val measured = key(before)
        assertTrue(com.appgate.brain.memory.FailedStrategies.allowed(restored, measured, 200L))
        assertEquals(legacy, key(before.copy(settle = Settle.BUSY)))
        assertEquals(legacy, key(before.copy(textExpansion = before.textExpansion!!.copy(targets = emptyList()))))
        for (capability in listOf("search", "open_item", "load_more")) assertEquals(key(old, capability), key(before, capability))
        com.appgate.brain.memory.FailedStrategies.record(restored, measured, false, 300L)
        val again = SiteModel.fromJson(restored.toJson())
        assertFalse(com.appgate.brain.memory.FailedStrategies.allowed(again, key(surface(180, false, 5)), 400L))
        assertFalse(com.appgate.brain.memory.FailedStrategies.allowed(again, legacy, 400L))
    }
}
