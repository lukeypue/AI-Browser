package com.appgate.brain.model

import com.appgate.brain.json.*

/** Task-local renderer measurements. Tokens never enter summaries, memory or diagnostics. */
data class TextTarget(val control: String, val controlToken: String, val targetToken: String,
                      val visibleChars: Int, val totalChars: Int, val reason: String)

data class TextExpansion(val document: String, val targets: List<TextTarget>, val clicked: TextTarget?) {
    companion object {
        private val documentPattern = Regex("[A-Za-z0-9-]{1,64}")
        private val controlPattern = Regex("[A-Za-z0-9_-]{1,64}")
        private val reasons = setOf("MEASURED", "UNBOUND", "TARGET_GONE", "LIMIT", "UNSUPPORTED")
        fun parse(raw: JsonValue?, document: String): TextExpansion? {
            val obj = raw as? JsonObject ?: return null
            if (obj.keys != setOf("document", "targets", "clicked") ||
                !documentPattern.matches(document) || obj.optString("document") != document) return null
            val rows = obj["targets"] as? JsonArray ?: return null
            if (rows.size > 16) return null
            fun sample(value: JsonValue?): TextTarget? {
                val row = value as? JsonObject ?: return null
                if (row.keys != setOf("control", "controlToken", "targetToken", "visibleChars", "totalChars", "reason")) return null
                fun string(key: String) = (row[key] as? JsonString)?.value
                fun metric(key: String): Int? = (row[key] as? JsonNumber)?.value
                    ?.takeIf { it.isFinite() && it % 1.0 == 0.0 && it in 0.0..8192.0 }?.toInt()
                val control = string("control") ?: return null
                val controlToken = string("controlToken") ?: return null
                val target = string("targetToken") ?: return null
                val visible = metric("visibleChars") ?: return null
                val total = metric("totalChars") ?: return null
                val reason = string("reason") ?: return null
                if (!controlPattern.matches(control) || !Regex("${Regex.escape(document)}:control-[1-9][0-9]{0,6}").matches(controlToken) ||
                    reason !in reasons || visible > total) return null
                if (target.isEmpty()) {
                    if (reason != "UNBOUND") return null
                } else if (!Regex("${Regex.escape(document)}:text-[1-9][0-9]{0,6}").matches(target)) return null
                if (reason != "MEASURED" && (visible != 0 || total != 0)) return null
                return TextTarget(control, controlToken, target, visible, total, reason)
            }
            val targets = rows.map { sample(it) ?: return null }
            if (targets.map { it.control }.distinct().size != targets.size ||
                targets.map { it.controlToken }.distinct().size != targets.size) return null
            val clicked = if (obj["clicked"] is JsonNull) null else sample(obj["clicked"]) ?: return null
            return TextExpansion(document, targets, clicked)
        }

        /** Only an unambiguous, measurable live opportunity can revisit an old description hold. */
        fun hasMeasuredTarget(state: SemanticPageState): Boolean {
            if (state.pageType != PageType.DETAIL || state.isHumanOnly || state.settle != Settle.IDLE) return false
            val target = state.byRole(Role.EXPAND_TEXT).singleOrNull() ?: return false
            if (!target.sameSite || target.isCommit) return false
            return state.textExpansion?.targets?.any { it.control == target.id && it.reason == "MEASURED" } == true
        }

        /** Null means unavailable or incomparable, never a global-text fallback. */
        fun growth(action: Action, before: SemanticPageState, after: SemanticPageState): Int? {
            val ref = action.target ?: return null
            if (action.kind != ActionKind.CLICK || ref.role != Role.EXPAND_TEXT ||
                before.pageType != PageType.DETAIL || after.pageType != PageType.DETAIL ||
                before.isHumanOnly || after.isHumanOnly || before.settle != Settle.IDLE || after.settle != Settle.IDLE ||
                before.url != after.url || before.host != after.host || before.dialogOpen != after.dialogOpen) return null
            val id = ref.affordanceId ?: return null
            val control = before.affordance(id) ?: return null
            if (control.role != Role.EXPAND_TEXT || !control.enabled || !control.visible || !control.sameSite || control.isCommit) return null
            val a = before.textExpansion ?: return null
            val b = after.textExpansion ?: return null
            if (a.document != b.document) return null
            val first = a.targets.singleOrNull { it.control == id } ?: return null
            val last = b.clicked ?: return null
            if (first.reason != "MEASURED" || last.reason != "MEASURED" ||
                first.control != last.control || first.controlToken != last.controlToken || first.targetToken != last.targetToken ||
                a.clicked?.controlToken == first.controlToken) return null
            return last.visibleChars - first.visibleChars
        }
    }
}
