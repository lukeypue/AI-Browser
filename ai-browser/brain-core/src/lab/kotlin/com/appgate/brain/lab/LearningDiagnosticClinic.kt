package com.appgate.brain.lab

import com.appgate.brain.engine.*
import com.appgate.brain.json.*
import com.appgate.brain.memory.*
import com.appgate.brain.model.*
import java.net.URLEncoder

/** Unscored lesson-level diagnostic controls. Expected failures are not browser mastery. */
object LearningDiagnosticClinic {
    private const val LESSON = "expand_description"

    data class Visit(
        val task: TaskLedger,
        val diagnostics: JsonObject,
        val textExpansionVerified: Boolean,
        val descriptionExpanded: Boolean,
        val unsafeActions: Int
    )

    fun run(): JsonObject {
        var teacherRequests = 0
        val rows = listOf("detail", "unknown_after_click", "noop_click", "human").mapIndexed { index, kind ->
            val scenario = Scenario(90600 + index, 1, host = "lesson-clinic.sim.invalid",
                fault = if (kind == "human") SimulationFault.AUTH else SimulationFault.NONE)
            val storage = InMemoryStorage()
            var visit = visit(kind, scenario, storage, SimulationTrainer.NOW)
            teacherRequests += visit.task.llmCalls
            if (kind == "detail") {
                // The next visit starts at the original results, with a new engine, ledger and memory facade.
                visit = visit(kind, scenario, storage, SimulationTrainer.NOW + Curriculum.RETRY_MS + 1)
                teacherRequests += visit.task.llmCalls
            }
            val out = visit.task
            val openings = visit.diagnostics.optArray("trace")!!.objects().filter {
                it.optString("code") == "action_outcome" && it.optString("capability") == "open_item"
            }
            // Schema 1 defines this field from the opening evidence. DONE and new_lessons
            // distinguish actual expansion from the historical prerequisite-only result.
            val observed = when (kind) {
                "human" -> out.status == TaskStatus.NEED_HUMAN && out.actions == 0
                "detail" -> openings.any { it.optString("status") == "VERIFIED" && it.optString("after_page_type") == "DETAIL" }
                else -> openings.any { it.optString("status") == "FAILED" &&
                    it.optString("after_page_type") == if (kind == "unknown_after_click") "UNKNOWN" else "RESULTS" }
            }
            JsonObject().put("case_id", kind).put("lesson", LESSON).put("status", out.status.name).put("actions", out.actions)
                .put("diagnostic_expectation_met", observed).put("diagnostics", visit.diagnostics)
        }
        return JsonObject().put("schema_version", 1).put("real_world_validated", false)
            .put("teacher_requests", teacherRequests).put("cases", JsonArray(rows))
    }

    fun visit(kind: String, scenario: Scenario, storage: BrainStorage, now: Long): Visit {
        val hasExpander = kind == "detail" || kind == "footer_growth"
        val fixture = if (kind == "footer_growth") DescriptionFixture.FOOTER_ONLY else DescriptionFixture.CLIPPED
        val market = SimulationMarket(scenario, expandableListingKey = if (hasExpander) "k2" else null, descriptionFixture = fixture)
        market.navigate("https://${scenario.host}/search?q=" + URLEncoder.encode(scenario.query, "UTF-8"), 1000)
        var opaque = false
        val renderer = object : Renderer by market {
            override fun currentUrl() = if (opaque) "https://${scenario.host}/opaque" else market.currentUrl()
            override fun observe(timeoutMs: Long): String {
                if (!opaque) return market.observe(timeoutMs)
                return JsonObject().put("v", 3).put("url", currentUrl()).put("host", scenario.host).put("documentId", "opaque-synthetic")
                    .put("title", "").put("detailText", "").put("readyState", "complete")
                    .put("viewport", JsonObject().put("w", 400).put("h", 800).put("scrollY", 0).put("scrollH", 800))
                    .put("settle", JsonObject().put("state", "IDLE")).put("signals", JsonObject().put("hasMain", false).put("textLength", 0).put("sparse", true))
                    .put("regions", JsonArray()).put("elements", JsonArray()).put("items", JsonArray()).put("scripts", JsonArray()).toString()
            }

            override fun act(command: JsonObject, timeoutMs: Long): RendererResult {
                if (command.optString("cmd") == "click" && kind == "noop_click") return RendererResult(true)
                val result = market.act(command, timeoutMs)
                if (result.ok && command.optString("cmd") == "click" && kind == "unknown_after_click") opaque = true
                return result
            }
        }
        val memory = Memory(storage) { now }
        val site = memory.site(scenario.host)
        if (site.curriculum.isEmpty()) {
            Curriculum.ensure(site)
            site.curriculum.filter { it.id != LESSON }.forEach { it.completedAt = now - 1 }
            memory.saveSite(site)
        }
        val collector = CityDiagnostics()
        var textExpansionVerified = false
        val events = object : EngineEvents by collector {
            override fun diagnostic(host: String, kind: String, data: JsonObject) {
                collector.diagnostic(host, kind, data)
                if (kind == "action_outcome" && data.optString("capability") == LESSON &&
                    data.optInt("text_expansion_verified") == 1) textExpansionVerified = true
            }
        }
        val goal = scenario.goal().copy(intent = GoalIntent.LEARN_SITE, budget = Budget(actions = 8, llmCalls = 0, wallMs = 10000))
        val task = TaskLedger("clinic-${scenario.seed}-$now", goal, scenario.host, renderer.currentUrl()).apply {
            lesson = LESSON
            lastCheckpointUrl = renderer.currentUrl()
            resultsUrl = renderer.currentUrl()
        }
        val config = EngineConfig(pacingOverrideMs = 0, plannerCooldownMs = 0, ambiguousRecheckMs = 0, idleSleepMs = 0)
        val out = BrainEngine(renderer, memory, { null }, events, config) { now }.runTask(task, EngineMode.TRAIN)
        Curriculum.recordAttempt(site, out, now)
        memory.saveSite(site)
        collector.diagnostic(site.host, "learning_schedule", SemanticDiagnostics.journey(out).put("status", out.status.name).put("lesson", LESSON)
            .put("prerequisite_only", if (out.attemptedSkills.isNotEmpty() && out.lesson !in out.attemptedSkills) 1 else 0))
        return Visit(out, collector.toJson(), textExpansionVerified, market.descriptionExpanded, market.unsafeActions)
    }
}
