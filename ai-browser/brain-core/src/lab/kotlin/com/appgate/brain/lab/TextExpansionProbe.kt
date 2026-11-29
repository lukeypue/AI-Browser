package com.appgate.brain.lab

import com.appgate.brain.json.*
import com.appgate.brain.model.*
import com.appgate.brain.perception.SpsParser
import com.appgate.brain.verify.Verifier
import com.appgate.brain.engine.*
import com.appgate.brain.memory.*
import java.io.File

/** Synthetic browser snapshots only; production parser/verifier, no alternate oracle. */
fun main() {
    val input = Json.parseObject(System.`in`.bufferedReader().readText())
    val parser = SpsParser()
    val before = parser.parse(input.optObject("before")!!)
    val after = parser.parse(input.optObject("after")!!)
    val target = before.byRole(Role.EXPAND_TEXT).single()
    val action = Action(ActionKind.CLICK, AffordanceRef(Role.EXPAND_TEXT, affordanceId = target.id),
        expect = listOf(Postcondition.TextExpanded))
    val result = Verifier.verify(action, before, after)
    val output = Json.obj("status" to result.status.name, "evidence" to JsonArray(result.evidence.map(::JsonString)))
    if (input.has("memory")) {
        val rawBefore = input.optObject("before")!!
        val rawAfter = input.optObject("after")!!
        var clicks = 0
        val renderer = object : Renderer {
            override fun observe(timeoutMs: Long) = (if (clicks == 0) rawBefore else rawAfter).toString()
            override fun currentUrl() = if (clicks == 0) before.url else after.url
            override fun act(command: JsonObject, timeoutMs: Long): RendererResult {
                if (command.optString("cmd") != "click" || command.optString("id") != target.id) return RendererResult(false)
                clicks++; return RendererResult(true)
            }
            override fun navigate(url: String, timeoutMs: Long) = RendererResult(false)
            override fun back(timeoutMs: Long) = RendererResult(false)
            override fun waitSettle(timeoutMs: Long) = RendererResult(true)
            override fun recover() = RendererResult(false)
            override fun isAlive() = true
            override fun setNetworkMode(mode: String, allowlist: List<String>, commitEndpoints: List<String>) = RendererResult(mode == "TRAIN")
        }
        val directory = File(input.optString("memory"))
        val memory = Memory(FileBrainStorage(directory)) { SimulationTrainer.NOW }
        val retained = memory.site(before.host).curriculum.any { it.id == "expand_description" && it.done }
        val goal = Goal("browser-expansion", if (retained) GoalIntent.INSPECT_ITEM else GoalIntent.LEARN_SITE,
            "synthetic description", "", emptyList(), targetUrl = before.url, budget = Budget(actions=2,llmCalls=0,wallMs=3000))
        val ledger = TaskLedger("browser-expansion", goal, before.host, before.url).apply { lesson = "expand_description" }
        var teacherChecks = 0
        BrainEngine(renderer, memory, { teacherChecks++; null }, object : EngineEvents {},
            EngineConfig(pacingOverrideMs=0,ambiguousRecheckMs=0,plannerCooldownMs=0,idleSleepMs=0)) { SimulationTrainer.NOW }
            .runTask(ledger, EngineMode.TRAIN)
        val saved = Memory(FileBrainStorage(directory)) { SimulationTrainer.NOW }.site(before.host)
        val completed = saved.curriculum.any { it.id == "expand_description" && it.done }
        output.put("engine_verified", "expand_description" in ledger.successfulSkills).put("clicks", clicks)
            .put("retained_before", retained).put("retained_after_reload", completed)
            .put("new_lessons", if (completed && !retained) 1 else 0).put("teacher_calls", ledger.llmCalls)
            .put("teacher_availability_checks", teacherChecks)
    }
    println(output)
}
