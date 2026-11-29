package com.appgate.brain.engine

import com.appgate.brain.json.*
import com.appgate.brain.memory.*
import com.appgate.brain.model.*
import com.appgate.brain.test.FakeSite
import org.junit.Assert.*
import org.junit.Test

class TextExpansionOutcomeTest {
    @Test fun unavailableDescriptionStopsWithoutAnotherClickOrDurableFailure() {
        val fake = FakeSite().apply { dialogShown = false; navigate("https://fake.market/item/1", 1000) }
        var clicks = 0
        val renderer = object : Renderer by fake {
            override fun observe(timeoutMs: Long): String {
                val raw = Json.parseObject(fake.observe(timeoutMs))
                raw.optArray("elements")!!.add(Json.obj("id" to "expand", "tag" to "button", "name" to "Read more", "visible" to true, "enabled" to true, "region" to "r2"))
                val sample = Json.obj("control" to "expand", "controlToken" to "doc:control-1", "targetToken" to "doc:text-1",
                    "visibleChars" to if (clicks == 0) 80 else 0, "totalChars" to if (clicks == 0) 724 else 0,
                    "reason" to if (clicks == 0) "MEASURED" else "TARGET_GONE")
                raw.put("documentId", "doc").put("textExpansion", Json.obj("document" to "doc",
                    "targets" to JsonArray().add(sample), "clicked" to if (clicks > 0) sample else null))
                return raw.toString()
            }
            override fun act(command: JsonObject, timeoutMs: Long): RendererResult { clicks++; return RendererResult(true) }
        }
        val storage = InMemoryStorage()
        val memory = Memory(storage)
        val steps = listOf(Step(StepKind.CLICK, Role.EXPAND_TEXT, expect = listOf(Postcondition.TextExpanded)))
        val ledger = TaskLedger("uncertain-expansion", Goal("uncertain-expansion", GoalIntent.LEARN_SITE, "synthetic", "", emptyList(), budget = Budget(actions=3,llmCalls=0,wallMs=3000)), fake.host, fake.url).apply {
            lesson="expand_description"; currentProgram=steps; programSource="planner"; programCapability="expand_description"; programPost=listOf(Postcondition.TextExpanded)
        }
        BrainEngine(renderer, memory, { null }, object : EngineEvents {}, EngineConfig(pacingOverrideMs=0,ambiguousRecheckMs=0,plannerCooldownMs=0)).runTask(ledger)
        val saved = Memory(storage).site(fake.host)
        assertEquals(1, clicks)
        assertEquals(TaskStatus.PARTIAL, ledger.status)
        assertTrue(saved.strategyFailures.isEmpty()); assertTrue(saved.failures.isEmpty()); assertTrue(saved.bindings.isEmpty())
        assertFalse("expand_description" in ledger.successfulSkills)
        assertEquals(0, saved.verifiedActions)
    }

    @Test fun delayedVisibleGrowthIsRecheckedOnceWithoutClickingAgain() {
        val fake = FakeSite().apply { dialogShown=false; navigate("https://fake.market/item/1", 1000) }
        var clicks = 0
        var postReads = 0
        val observed = mutableListOf<JsonObject>()
        val renderer = object : Renderer by fake {
            override fun observe(timeoutMs: Long): String {
                val raw = Json.parseObject(fake.observe(timeoutMs))
                if (clicks > 0) postReads++
                if (clicks == 0) raw.optArray("elements")!!.add(Json.obj("id" to "expand", "tag" to "button",
                    "name" to "Read more", "visible" to true, "enabled" to true, "region" to "r2"))
                val sample = Json.obj("control" to "expand", "controlToken" to "doc:control-1", "targetToken" to "doc:text-1",
                    "visibleChars" to if (postReads >= 2) 600 else 80, "totalChars" to 724, "reason" to "MEASURED")
                return raw.put("documentId","doc").put("textExpansion", Json.obj("document" to "doc", "targets" to
                    (if (clicks == 0) JsonArray().add(sample) else JsonArray()), "clicked" to if (clicks > 0) sample else null)).toString()
            }
            override fun act(command: JsonObject, timeoutMs: Long): RendererResult { clicks++; return RendererResult(true) }
        }
        val memory = Memory(InMemoryStorage())
        val steps = listOf(Step(StepKind.CLICK,Role.EXPAND_TEXT,expect=listOf(Postcondition.TextExpanded)))
        val ledger = TaskLedger("delayed-description", Goal("delayed-description",GoalIntent.LEARN_SITE,"synthetic","",emptyList(),
            budget=Budget(actions=2,llmCalls=0,wallMs=3000)),fake.host,fake.url).apply {
            lesson="expand_description"; currentProgram=steps; programSource="planner"; programCapability="expand_description"
            programPost=listOf(Postcondition.TextExpanded)
        }
        val events = object : EngineEvents { override fun diagnostic(host:String, kind:String, data:JsonObject) {
            if(kind == "action_outcome") observed += data
        }}
        BrainEngine(renderer,memory,{null},events,EngineConfig(pacingOverrideMs=0,ambiguousRecheckMs=0,plannerCooldownMs=0))
            .runTask(ledger)
        assertEquals(1, clicks)
        assertEquals(1, observed.single().optInt("observation_rechecks"))
        assertEquals(1, observed.single().optInt("text_expansion_verified"))
        assertTrue("expand_description" in ledger.successfulSkills)
    }
}
