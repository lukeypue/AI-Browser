package com.appgate.brain.diagnostics
import com.appgate.brain.json.*
import java.time.Instant
import java.security.MessageDigest
import java.util.concurrent.*
import kotlin.math.abs
data class PhoneTestContext(val id:String,val startedElapsed:Long,val startedWall:Long,val trimGeneration:Int,val bootId:Int=0,val appRevision:String?=null,val versionCode:Int?=null)
object PhoneReportExporter {
 private val codes=setOf("planner_outcome","learning_schedule","task_lifecycle","memory_checkpoint","learning_test_start","learning_test_end","learning_test_interrupted","step","task_finished","verified_progress","need_human","need_grant","renderer_gone","service_timeout","job_error","watchdog","action_outcome","learning_recheck","learning_recovery","learning_outcome","net_blocked","net_unknown_mutation")
 private val pages=setOf("HOME","SEARCH","RESULTS","FACET_PANEL","DETAIL","PROFILE","MESSAGES","DIALOG","AUTH_WALL","CHALLENGE","ERROR","UNKNOWN")
 private val statuses=setOf("VERIFIED","FAILED","AMBIGUOUS","HUMAN_NEEDED","UNKNOWN","PENDING","RUNNING","NEED_HUMAN","NEED_GRANT","DONE","ABANDONED","PAUSED","PARTIAL","BUDGET_EXHAUSTED")
 private val phases=setOf("START","SEARCH","CONSTRAIN","COLLECT","INSPECT","PREPARE_MESSAGE","PREVIEW","DONE","UNKNOWN")
 private val diagnostics=setOf("MEMORY_SNAPSHOT","STRATEGY_HELD","STRATEGY_FAILURE_SAVED","STRATEGY_SUCCESS_SAVED","STRATEGY_NOT_RECORDED","VERIFIED","NO_TARGET","REPEAT_STATE_LIMIT","OUTSIDE_TASK_HOST","ACTION_REJECTED","STALE_DOCUMENT","RENDERER_TIMEOUT","INTERLOCK_BLOCKED","UNMET_EXPECTATION","PAGE_UNSETTLED","AUTH_WALL","CHALLENGE","UNEXPECTED_HOST","MODEL_UNCERTAIN","UNKNOWN")
 private val capabilities=setOf("search","constrain_numeric","select_facet","scroll_results","seek_pagination","next_page","load_more","sort_results","open_item","expand_description","go_back","dismiss_dialog","open_filters","open_facet","apply_filters","open_category","prepare_message","commit_send","navigate","custom","UNKNOWN")
 private val recheckReasons=setOf("UNKNOWN","PROBE_UNAVAILABLE","HUMAN_HOLD","PAGE_BUSY","ALL_LESSONS_COMPLETE","COOLDOWN","PAGINATION_DISCOVERY_COOLDOWN","NOT_OBSERVED_AVAILABLE","PROCEDURE_COOLDOWN","NO_TARGET_ON_HOME","NO_TARGET_ON_SEARCH","NO_TARGET_ON_RESULTS","NO_TARGET_ON_FACET_PANEL","NO_TARGET_ON_DETAIL","NO_TARGET_ON_PROFILE","NO_TARGET_ON_MESSAGES","NO_TARGET_ON_DIALOG","NO_TARGET_ON_AUTH_WALL","NO_TARGET_ON_CHALLENGE","NO_TARGET_ON_ERROR","NO_TARGET_ON_UNKNOWN")
 private fun reason(value:String):String=if(value.matches(Regex("cooldown:[0-9]+s"))) "COOLDOWN" else enum(value.uppercase(java.util.Locale.ROOT),recheckReasons)
 private val verificationFlags=setOf("optional_step","observation_read_failed","text_expansion_verified","semantic_changed","route_changed")
 private val counts=verificationFlags+setOf("expected_checks","satisfied_checks","unmet_checks","observation_rechecks","target_controls_before","target_controls_after")+setOf("http_status","planner_elapsed_ms","task_sequence","program_sequence","action_sequence","rehearsal","neutral_scroll_only","prerequisite_only","lesson_attempted","lesson_done","no_progress_retries","cooldown_remaining_ms","strategy_key_same","detail_controls","dialog_open","scroll_y","scroll_height","viewport_height","before_present","program_present","source_eligible","outcome_blocked","memory_loaded","memory_missing","memory_read_failed","memory_invalid","memory_loaded_failures","memory_loaded_lessons","memory_loaded_bindings","memory_save_acks","memory_strategy_holds","memory_lessons_done","memory_bindings","strategy_prior_failures","strategy_current_failures","outcome_verified","outcome_neutral","outcome_rememberable","before_results","after_dialog","dialog_detail_controls","teacher_attempts","closers","facet_openers","new_lessons","lessons_complete","lessons_total","pending","inspected","items","controls","search_boxes","result_links","facet_controls","dialog_controls","next_controls","load_more_controls","new_items","decisions","verified_skills")
 private val sites=mapOf("facebook.com" to "FACEBOOK","www.facebook.com" to "FACEBOOK","m.facebook.com" to "FACEBOOK","ksl.com" to "KSL","www.ksl.com" to "KSL","classifieds.ksl.com" to "KSL","cars.ksl.com" to "KSL","offerup.com" to "OFFERUP","www.offerup.com" to "OFFERUP","ebay.com" to "EBAY","www.ebay.com" to "EBAY","craigslist.org" to "CRAIGSLIST","www.craigslist.org" to "CRAIGSLIST","autotrader.com" to "AUTOTRADER","www.autotrader.com" to "AUTOTRADER","cars.com" to "CARS_COM","www.cars.com" to "CARS_COM")
 private fun enum(value:String,allowed:Set<String>)=value.takeIf{it in allowed}?:"UNKNOWN"
 private fun count(value:JsonValue?):Long?=value?.asDoubleOrNull()?.takeIf{it.isFinite()&&it>=0&&it<=1_000_000&&it%1.0==0.0}?.toLong()
 private val journeyEnums=mapOf(
  "action_kind" to setOf("CLICK","TYPE","SELECT","SCROLL","NAVIGATE","BACK","WAIT","DISMISS","SET_RANGE","UNKNOWN"),
  "target_class" to setOf("ITEM","TEXT_EXPANDER","SEARCH","FILTER","PAGINATION","DIALOG","OTHER","NONE","UNKNOWN"),
  "primary_expectation" to setOf("RESULTS_CHANGED","RESULT_ORDER_CHANGED","NEW_RESULTS","END_OF_RESULTS","TEXT_EXPANDED","DIALOG_CLOSED","DIALOG_OPENED","URL_CHANGED","COMPOSER_READY","SCROLLED_DOWN","PAGE_TYPE_IS","CONSTRAINT_APPLIED","DETAIL_MATCHES","URL_QUERY_HAS","ROLE_APPEARED","VALUE_IS","ANY_OF","NONE","UNKNOWN"),
  "verification_reason" to setOf("VERIFIED","HUMAN_REQUIRED","NO_EXPECTATIONS","RECHECK_UNREADABLE","ITEM_IDENTITY_UNCONFIRMED","PAGE_UNSETTLED","NO_SEMANTIC_CHANGE","EXPECTATION_UNMET","TEXT_TARGET_UNAVAILABLE","TEXT_TARGET_NO_GROWTH","UNKNOWN"),
  "proposal_rejection" to setOf("GIVE_UP","EMPTY","LOW_CONFIDENCE","INCOMPATIBLE","WRONG_TARGET","HELD_PROCEDURE","DUPLICATE","UNKNOWN"),
  "before_page_type" to (pages+"NOT_OBSERVED"),"after_page_type" to (pages+"NOT_OBSERVED"),
  "before_settle" to setOf("IDLE","BUSY","UNKNOWN","NOT_OBSERVED"),"after_settle" to setOf("IDLE","BUSY","UNKNOWN","NOT_OBSERVED"),
  "program_source" to setOf("SKILL","COMPILED","PLANNER","LOCAL","NAVIGATE","NONE","UNKNOWN"),
  "planner_provider" to setOf("OPENAI","ANTHROPIC","OPENAI_COMPATIBLE","GROQ","GEMINI","UNKNOWN"),
  "planner_failure" to com.appgate.brain.planner.PlannerFailure.values().map{it.name}.toSet(),
  "planner_outcome" to setOf("LOCAL_REPAIR","UNAVAILABLE","TASK_BUDGET","STATE_LIMIT","REPAIR_COOLDOWN","PROPOSAL_STARTED","PROPOSAL_RETURNED","PROPOSAL_REJECTED","REFUSED","ERROR","NEEDS_HUMAN","GIVE_UP","EMPTY","LOW_CONFIDENCE","INCOMPATIBLE","ACCEPTED_STARTED","ACCEPTED_HELD","UNKNOWN"))
 /** Shared pure allowlist for phone and synthetic City. No host, IDs, text or arbitrary extras. */
 fun projectEvent(kind:String,extra:JsonObject):JsonObject? {
  if(kind !in codes)return null
  val page=extra.optObject("after")?:extra.optObject("before")?:extra.optObject("page")?:extra
  val counters=JsonObject();counts.forEach{k->count(extra[k]?:page[k])?.takeIf{k !in verificationFlags+setOf("rehearsal","neutral_scroll_only","prerequisite_only","lesson_attempted","lesson_done","strategy_key_same","dialog_open") || it<=1}?.let{counters.put(k,it)}}
  if(counters.has("observation_rechecks") && counters.optInt("observation_rechecks")>2)counters.remove("observation_rechecks")
  if(counters.has("http_status") && counters.optInt("http_status") !in 100..599)counters.remove("http_status")
  val out=Json.obj("code" to kind,"page_type" to enum(page.optString("page_type"),pages),"status" to enum(extra.optString("status"),statuses),"phase" to enum(extra.optString("phase"),phases),"diagnostic_code" to enum(extra.optString("code"),diagnostics),"counters" to counters,"lesson" to enum(extra.optString("lesson").ifBlank{extra.optString("rehearsal")},capabilities),"capability" to enum(extra.optString("capability"),capabilities),"recheck_reason" to reason(extra.optString("reason")))
  journeyEnums.forEach{(key,allowed)->if(extra.has(key))out.put(key,enum(extra.optString(key),allowed))}
  extra.optArray("pending_states")?.let{states->
   val rows=states.objects().filter{it.optString("lesson") in capabilities && it.optString("lesson")!="UNKNOWN"}.distinctBy{it.optString("lesson")}.take(11).map{
    Json.obj("lesson" to it.optString("lesson"),"opportunity" to enum(it.optString("opportunity"),setOf("AVAILABLE","ABSENT","UNKNOWN")),"cooling" to it.optBoolean("cooling"),"live_target" to enum(it.optString("live_target"),capabilities))
   };out.put("pending_lessons",JsonArray(rows))
  }
  return out
 }
 fun export(c:PhoneTestContext,e:List<JsonObject>,n:Long,w:Long,t:Int,i:Boolean,r:String,v:Int,currentBoot:Int=0):JsonObject {
  require(r.matches(Regex("[0-9a-f]{40}")));require(v>=0)
  val own=e.filter{it.optString("test_id")==c.id&&it.optInt("boot",-1)==c.bootId}
  val crossedBoot=currentBoot!=c.bootId
  require((c.appRevision==null)==(c.versionCode==null))
  c.appRevision?.let{require(it.matches(Regex("[0-9a-f]{40}")))}
  c.versionCode?.let{require(it>=0)}
  // A legacy interrupted context has no trustworthy starting build. Never guess.
  require(!(i||crossedBoot)||c.appRevision!=null)
  val buildChanged=c.appRevision!=null&&(c.appRevision!=r||c.versionCode!=v)
  require(!buildChanged||i||crossedBoot)
  val endElapsed=if(crossedBoot)own.maxOfOrNull{it.optLong("elapsed",c.startedElapsed)}?:c.startedElapsed else n
  val elapsed=(endElapsed-c.startedElapsed).coerceIn(0,86_400_000)
  val current=own.filter{it.optLong("elapsed",-1) in c.startedElapsed..endElapsed}.sortedBy{it.optLong("elapsed")}
  val output=JsonArray()
  current.forEach { raw ->
   val projected=projectEvent(raw.optString("kind"),raw.optObject("x")?:JsonObject())?:return@forEach
   projected.put("site",sites[raw.optString("host").lowercase()]?:"UNKNOWN")
    .put("elapsed_ms",(raw.optLong("elapsed")-c.startedElapsed).coerceIn(0,elapsed))
   output.add(projected)
  }
  val end=current.lastOrNull{it.optString("kind")=="learning_test_end"}?.optObject("x")?:JsonObject()
  val reason=when(end.optString("reason")){"deadline"->"deadline";"stopped"->"stopped";"browser opened"->"browser";"search started","message task started"->"search";"replaced"->"replaced";"service ended"->"service_destroyed";else->if(i)"interrupted" else "unknown"}
  val flags=Json.obj("trimmed" to (t!=c.trimGeneration),"clock_changed" to (crossedBoot || abs((w-c.startedWall)-(n-c.startedElapsed))>60_000 || n<c.startedElapsed),"interrupted" to (i||crossedBoot))
  val summary=Json.obj("verified" to (count(end["verified_actions"])?:0),"failed" to (count(end["failed_actions"])?:0),"tasks" to (count(end["tasks"])?:0),"verified_skills" to (count(end["verified_procedure_uses"])?:0),"end_reason" to reason)
  for(key in (listOf("new_lessons","neutral_programs","held_programs","planner_errors","diagnostic_events")+com.appgate.brain.planner.PlannerFailureDiagnostics.summaryKeys))if(end.has(key))count(end[key])?.let{summary.put(key,it)}
  val report=Json.obj("schema_version" to 2,"report_id" to c.id,"app_revision" to (c.appRevision?:r),"version_code" to (c.versionCode?:v),"started_at_utc" to Instant.ofEpochMilli(c.startedWall.coerceAtLeast(0)).toString(),"elapsed_ms" to elapsed,"flags" to flags,"summary" to summary,"events" to output)
  var kept=output.toList().takeLast(8000)
  if(kept.size!=output.size)flags.put("trimmed",true)
  report.put("events",JsonArray(kept))
  while(canonical(report).toByteArray(Charsets.UTF_8).size>1_048_576 && kept.isNotEmpty()) {
   flags.put("trimmed",true);kept=kept.drop((kept.size/4).coerceAtLeast(1));report.put("events",JsonArray(kept))
  }
  require(canonical(report).toByteArray(Charsets.UTF_8).size<=1_048_576)
  return report
 }
 fun canonical(v:JsonValue):String=when(v){
  is JsonObject->v.keys.sorted().joinToString(",","{","}"){Json.write(JsonString(it))+":"+canonical(v[it]?:JsonNull)}
  is JsonArray->v.joinToString(",","[","]"){canonical(it)}
  else->v.toString()
 }
 fun sha256(v:JsonValue):String=MessageDigest.getInstance("SHA-256").digest(canonical(v).toByteArray(Charsets.UTF_8)).joinToString(""){"%02x".format(it)}
}
class SerialDiagnosticWriter:AutoCloseable {
 private val executor=Executors.newSingleThreadExecutor{r->Thread(r,"brain-diag").apply{isDaemon=true}}
 fun append(write:()->Unit){executor.execute(write)}
 fun <T> snapshot(read:()->T):Future<T> = executor.submit(Callable{read()})
 override fun close(){executor.shutdown()}
}
object PhoneQueuePolicy {
 fun canAdd(count:Int,bytes:Long,size:Int):Boolean=count in 0..9 && bytes>=0 && size in 1..1_048_576 && bytes+size<=10L*1_048_576
 fun canRetry(ageMs:Long):Boolean=ageMs in 0 until 7L*86_400_000
}
