package com.appgate.brain.engine

import com.appgate.brain.model.*
import com.appgate.brain.perception.FilterControls
import com.appgate.brain.util.Hashing

/** Values live only in the current task. Persistent opportunities contain roles and shapes. */
data class LearningTarget(
    val skillId: String,
    val params: Map<String, String> = emptyMap(),
    val constraints: List<Constraint> = emptyList()
)

object LearningOpportunities {
    private val choiceKeys = setOf("make", "model", "condition", "fuel", "transmission", "body_style", "drivetrain", "color")
    private val numericKeys = setOf("price", "mileage", "year", "distance", "bedrooms", "bathrooms")
    private val unsafe = setOf(Role.LOGIN, Role.ACCOUNT, Role.COMPOSER_INPUT, Role.MESSAGE_SELLER, Role.ATTACH)
    private fun controls(page: SemanticPageState) = page.affordances.filter {
        it.visible && it.enabled && it.sameSite && !it.isCommit && !it.role.isCommit && it.role !in unsafe &&
            (it.role != Role.CLOSE || !page.dialogOpen || FilterControls.inDialog(it))
    }
    private fun canonical(key: String?): String? = key?.takeIf { it.removeSuffix("_min").removeSuffix("_max") in choiceKeys + numericKeys }
    private fun alternative(a: Affordance): String? = a.choices.firstOrNull {
        it.isNotBlank() && !it.equals(a.value, true) && it.lowercase() !in setOf("all", "any", "select", "choose", "none")
    }
    private fun numeric(value: String?): String? = value?.replace(",", "")?.replace("$", "")?.trim()?.toDoubleOrNull()
        ?.takeIf { it.isFinite() && it >= 0 }?.let { if (it == it.toLong().toDouble()) it.toLong().toString() else it.toString() }

    /** An open overlay that holds filter controls is the lesson's workspace, never an obstacle to dismiss. */
    fun dialogHoldsFilters(page: SemanticPageState): Boolean = page.dialogOpen && page.affordances.any { a ->
        a.visible && FilterControls.isFilter(a) && FilterControls.inDialog(a)
    }

    fun target(page: SemanticPageState, lesson: String): LearningTarget? {
        if (page.isHumanOnly || page.settle != Settle.IDLE || page.pageType in setOf(PageType.ERROR, PageType.MESSAGES, PageType.PROFILE)) return null
        val controls = controls(page)
        fun has(role: Role) = controls.any { it.role == role }
        val filterSheet = page.pageType == PageType.FACET_PANEL || dialogHoldsFilters(page)
        if (page.dialogOpen && !filterSheet && has(Role.CLOSE)) return LearningTarget("dismiss_dialog")
        // Focused demonstration checks can practice a prerequisite on its own.
        // These do not add or complete unrelated curriculum lessons.
        if (lesson in setOf("open_filters", "open_facet", "apply_filters", "open_category")) {
            val role = when (lesson) {
                "apply_filters" -> Role.FACET_APPLY
                "open_category" -> Role.CATEGORY_LINK
                else -> Role.FACET_OPEN
            }
            return controls.firstOrNull { it.role == role && (lesson != "open_facet" || canonical(it.facetKey) != null) }
                ?.let { LearningTarget(lesson, it.facetKey?.let { key -> mapOf("key" to key) }.orEmpty()) }
        }
        // Search is a prerequisite only while getting to a results context, never repeated on results.
        if (lesson != "dismiss_dialog" && page.pageType in setOf(PageType.HOME, PageType.SEARCH, PageType.UNKNOWN) && has(Role.SEARCH_BOX))
            return LearningTarget("search")
        val results = page.pageType == PageType.RESULTS
        val facets = results || filterSheet
        val canSeekPagination = results && !page.dialogOpen && page.resultKeys.isNotEmpty() &&
            page.viewportHeight > 0 && page.scrollHeight > page.scrollY + page.viewportHeight + 200
        fun openItem(): LearningTarget? = if (!results) null else controls.firstOrNull { it.role == Role.RESULT_ITEM && it.itemKey != null && it.itemKey in page.resultKeys }
            ?.let { LearningTarget("open_item", mapOf("item" to it.itemKey!!)) }
        // Inside a filter sheet, an unexpanded opener that names a facet (the "Make" accordion) is the next prerequisite.
        fun openFacet(keys: Set<String>): LearningTarget? = if (!facets) null else controls.firstOrNull {
            it.role == Role.FACET_OPEN && it.features["expanded"] == 0.0 && it.facetKey != null && it.facetKey.removeSuffix("_min").removeSuffix("_max") in keys
        }?.let { LearningTarget("open_facet", mapOf("key" to it.facetKey!!)) }
        // A choice facet is either a select/combobox with options, or a group of toggles whose names are the options.
        fun choiceValue(a: Affordance): String? = alternative(a) ?: a.name.takeIf { (a.facetKind == "toggle" || a.facetKind == "choice" && a.features["aria:option"] > 0) && !a.selected && it.isNotBlank() }
        return when (lesson) {
            "search" -> if (has(Role.SEARCH_BOX)) LearningTarget("search") else null
            "next_page" -> if (results && has(Role.PAGE_NEXT)) LearningTarget(lesson)
                else if (canSeekPagination && !has(Role.LOAD_MORE)) LearningTarget("seek_pagination") else null
            "load_more" -> if (results && has(Role.LOAD_MORE)) LearningTarget(lesson)
                else if (canSeekPagination && !has(Role.PAGE_NEXT)) LearningTarget("seek_pagination") else null
            "scroll_results" -> if (results && page.resultKeys.isNotEmpty() && page.scrollHeight > page.scrollY + page.viewportHeight + 200) LearningTarget(lesson) else null
            "sort_results" -> if (!results) null else controls.firstOrNull { it.role == Role.SORT && alternative(it) != null }
                ?.let { LearningTarget(lesson, mapOf("order" to alternative(it)!!),
                    listOf(Constraint("sort", ConstraintOp.EQ, alternative(it)!!, sources = setOf(ConstraintSource.FILTERABLE)))) }
            "select_facet" -> if (!facets) null else {
                val facet = controls.firstOrNull { it.role == Role.FACET && it.facetKey in choiceKeys && choiceValue(it) != null }
                if (facet != null) {
                    val key = facet.facetKey!!; val value = choiceValue(facet)!!
                    LearningTarget(lesson, mapOf("key" to key, "value" to value), listOf(Constraint(key, ConstraintOp.EQ, value,
                        sources = setOf(ConstraintSource.FILTERABLE))))
                } else openFacet(choiceKeys) ?: if (!filterSheet && controls.any { it.role == Role.FACET_OPEN && it.facetKey == null }) LearningTarget("open_filters") else null
            }
            "constrain_numeric" -> if (!facets) null else {
                val facet = controls.firstOrNull { it.role == Role.FACET && canonical(it.facetKey)?.removeSuffix("_min")?.removeSuffix("_max") in numericKeys &&
                    (it.facetKind in setOf("numeric_min", "numeric_max", "range") || it.inputType == "number" ||
                        (it.facetKind == "choice" && it.choices.any { choice -> numeric(choice) != null && numeric(choice) != numeric(it.value) })) }
                if (facet != null) {
                    val base = facet.facetKey!!.removeSuffix("_min").removeSuffix("_max")
                    val minimum = facet.facetKey.endsWith("_min") || facet.facetKind == "numeric_min" ||
                        (base == "year" && !facet.facetKey.endsWith("_max") && facet.facetKind != "numeric_max")
                    val key = base + if (minimum) "_min" else "_max"
                    val defaults = when (base) { "mileage" -> listOf("150000", "100000"); "year" -> listOf("2015", "2018"); "distance" -> listOf("50", "100");
                        "bedrooms", "bathrooms" -> listOf("2", "3"); else -> listOf("8000", "10000") }
                    val value = if (facet.facetKind == "choice") facet.choices.mapNotNull { numeric(it) }.first { it != numeric(facet.value) }
                        else defaults.first { it != numeric(facet.value) }
                    LearningTarget(lesson, mapOf("key" to key, "value" to value), listOf(Constraint(base, if (minimum) ConstraintOp.GTE else ConstraintOp.LTE,
                        value, sources = setOf(ConstraintSource.FILTERABLE))))
                } else openFacet(numericKeys) ?: if (!filterSheet && controls.any { it.role == Role.FACET_OPEN && it.facetKey == null }) LearningTarget("open_filters") else null
            }
            "open_item" -> openItem()
            "expand_description" -> if (page.pageType == PageType.DETAIL && has(Role.EXPAND_TEXT)) LearningTarget(lesson) else openItem()
            "go_back" -> if (page.pageType == PageType.DETAIL) LearningTarget(lesson) else openItem()
            "dismiss_dialog" -> null
            else -> null
        }
    }

    private fun descriptionItems(page: SemanticPageState): List<String> {
        val safe = controls(page).filter { it.role == Role.RESULT_ITEM }.mapNotNull { it.itemKey }.toHashSet()
        return page.results?.itemKeys.orEmpty().asSequence().filter { it in safe }
            .distinct().take(SiteModel.MAX_DESCRIPTION_PROBES).toList()
    }

    /** Advance past the actual verified click only when its settled destination lacks the lesson.
     * A modal, busy page or human boundary leaves the probe inconclusive. */
    fun recordDescriptionProbe(site: SiteModel, before: SemanticPageState, after: SemanticPageState, item: String) {
        if (before.pageType != PageType.RESULTS || before.settle != Settle.IDLE ||
            after.pageType != PageType.DETAIL || after.settle != Settle.IDLE ||
            before.isHumanOnly || after.isHumanOnly || before.dialogOpen || after.dialogOpen ||
            before.host != after.host || target(after, "expand_description") != null) return
        val items = descriptionItems(before)
        val opened = items.indexOf(item)
        if (opened >= 0) site.descriptionProbeIndex = (opened + 1) % items.size
    }

    /** A held result is not evidence that every other result is unusable.
     * Keep values task-local, deduplicate stable item keys, and bound each probe. */
    fun targets(page: SemanticPageState, lesson: String, descriptionProbeIndex: Int = 0): List<LearningTarget> {
        val first = target(page, lesson) ?: return emptyList()
        if (lesson in setOf("select_facet", "constrain_numeric") && first.skillId in setOf("open_facet", lesson)) {
            // A held facet does not hold every other workspace in its lesson family.
            // Reuse target() so direct values, prerequisite order and safety stay identical.
            val role = if (first.skillId == lesson) Role.FACET else Role.FACET_OPEN
            return controls(page).asSequence().filter { it.role == role }
                .mapNotNull { opener -> target(page.copy(affordances =
                    listOf(opener) + page.affordances.filter { it.id != opener.id }), lesson) }
                .filter { it.skillId == first.skillId }
                .distinctBy { it.params["key"] }.take(8).toList()
        }
        if (first.skillId != "open_item") return listOf(first)
        if (lesson == "expand_description") {
            val items = descriptionItems(page)
            if (items.isEmpty()) return emptyList()
            val start = Math.floorMod(descriptionProbeIndex, items.size)
            return List(minOf(8, items.size)) { step ->
                first.copy(params = mapOf("item" to items[(start + step) % items.size]))
            }
        }
        return controls(page).asSequence()
            .filter { it.role == Role.RESULT_ITEM && it.itemKey != null && it.itemKey in page.resultKeys }
            .distinctBy { it.itemKey }.take(8)
            .map { first.copy(params = mapOf("item" to it.itemKey!!)) }.toList()
    }

    /** Observations from unrelated page contexts cannot erase a lesson seen elsewhere. */
    fun observe(site: SiteModel, page: SemanticPageState, now: Long) {
        if (page.isHumanOnly || page.settle != Settle.IDLE || page.host.removePrefix("www.") != site.host.removePrefix("www.")) return
        val relevant = when (page.pageType) {
            PageType.HOME, PageType.SEARCH, PageType.UNKNOWN -> setOf("search", "dismiss_dialog")
            PageType.RESULTS -> setOf("search", "constrain_numeric", "select_facet", "next_page", "load_more", "scroll_results", "sort_results", "open_item", "dismiss_dialog") +
                site.curriculum.filter { it.id in setOf("expand_description", "go_back") && it.observedAt == 0L }.map { it.id }
            PageType.FACET_PANEL -> setOf("constrain_numeric", "select_facet")
            PageType.DETAIL -> setOf("expand_description", "go_back", "dismiss_dialog")
            PageType.DIALOG -> setOf("dismiss_dialog")
            else -> emptySet()
        }
        if (relevant.isEmpty()) return
        site.learningObservedAt = now
        val safe = controls(page)
        site.learningFacetKeys += safe.filter { it.role == Role.FACET || it.role == Role.FACET_OPEN }.mapNotNull { canonical(it.facetKey) }
        for (item in site.curriculum.filter { it.id in relevant }) {
            val target = target(page, item.id)
            // A dialog prerequisite is not evidence of the hidden page's other capabilities.
            if (target?.skillId == "dismiss_dialog" && item.id != "dismiss_dialog") continue
            // Discovery becoming unavailable at the footer is not a layout repair.
            // Only this lesson's pagination controls can reopen its cooldown.
            val pagination = item.id in setOf("next_page", "load_more")
            val capability = if (pagination) item.id else target?.skillId ?: item.id
            val targetShape = if (pagination) item.id else target?.skillId
            val shape = Hashing.short("${page.pageType}|${page.dialogOpen}|$targetShape|" +
                com.appgate.brain.memory.FailedStrategies.controlShape(page, capability))
            // A normal results -> drawer -> results cycle is not a repaired layout.
            val changedLayout = item.observedPage == page.pageType.name && item.opportunityShape.isNotBlank() && item.opportunityShape != shape
            val newlyExposedTarget = item.opportunity == "ABSENT" && target?.skillId == item.id
            if (changedLayout || newlyExposedTarget) item.retryAt = 0L
            item.opportunityShape = shape
            item.observedPage = page.pageType.name
            item.observedAt = now
            item.opportunity = if (target != null) "AVAILABLE" else "ABSENT"
        }
    }
}
