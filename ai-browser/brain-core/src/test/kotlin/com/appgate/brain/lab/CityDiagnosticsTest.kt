package com.appgate.brain.lab
import org.junit.Assert.*
import org.junit.Test
import org.junit.Rule
import org.junit.rules.TemporaryFolder
import com.appgate.brain.engine.Curriculum
import com.appgate.brain.json.Json
import com.appgate.brain.memory.FileBrainStorage
import com.appgate.brain.memory.InMemoryStorage
import com.appgate.brain.memory.Memory
import com.appgate.brain.model.TaskStatus
class CityDiagnosticsTest {
 @get:Rule val temporaryFolder = TemporaryFolder()
 @Test fun realEngineEpisodeKeepsBoundedSanitizedTraceWithoutChangingScore() {
  val scenario=SimulationTrainer.evaluationCases("practice.sim.invalid",1000).first()
  val first=SimulationTrainer().episode(scenario,emptyMap())
  val market=SimulationMarket(scenario)
  val ledger=com.appgate.brain.model.TaskLedger("noop",scenario.goal(),scenario.host,market.currentUrl())
  com.appgate.brain.engine.BrainEngine(market,com.appgate.brain.memory.Memory(com.appgate.brain.memory.InMemoryStorage()){SimulationTrainer.NOW},{null},object:com.appgate.brain.engine.EngineEvents{},com.appgate.brain.engine.EngineConfig(pacingOverrideMs=0,plannerCooldownMs=0,ambiguousRecheckMs=0,idleSleepMs=0)){SimulationTrainer.NOW}.runTask(ledger)
  assertEquals("recording must not affect frozen scoring",EpisodeScorer.score(scenario,market,ledger).toJson(),first.score.toJson())
  val d=first.toJson().optObject("diagnostics");assertNotNull("City must retain actual engine events",d)
  assertTrue(d!!.optInt("events_seen")>0);assertTrue(d.optArray("trace")!!.size in 1..6)
  assertFalse(d.toString().contains("https://"));assertFalse(d.toString().contains("rationale"))
 }
 @Test fun reopenedDetailLessonVerifiesExpansionWithoutTeacher() {
  val clinic = LearningDiagnosticClinic.run()
  val detail = clinic.optArray("cases")!!.objects().single { it.optString("case_id") == "detail" }
  assertEquals("The warm visit must complete the actual expansion lesson", "DONE", detail.optString("status"))
  assertTrue("The receiver must still recognize the verified prerequisite", detail.optBoolean("diagnostic_expectation_met"))
  assertTrue("The warm visit must verify both opening and expanding", detail.optObject("diagnostics")!!.optInt("action_verified") >= 2)
  assertEquals("Expansion must be a newly verified lesson", 1, detail.optObject("diagnostics")!!.optInt("new_lessons"))
  assertEquals(0, clinic.optInt("teacher_requests"))
 }

 @Test fun absentDetailOpportunityNeedsPersistedExperienceToFindAndVerifyExpansion() {
  for (scenario in listOf(
      Scenario(90600, host = "lesson-clinic.sim.invalid"),
      Scenario(91703, host = "held-out.sim.invalid", queryVariant = 1)
  )) {
   val now = SimulationTrainer.NOW
   val later = now + Curriculum.RETRY_MS + 1
   val folder = temporaryFolder.newFolder()
   val cold = LearningDiagnosticClinic.visit("detail", scenario, FileBrainStorage(folder), now)
   val reset = LearningDiagnosticClinic.visit("detail", scenario, InMemoryStorage(), later)
   for (visit in listOf(cold, reset)) {
    assertEquals(TaskStatus.PARTIAL, visit.task.status)
    assertTrue("A first visit must reach a real detail", "open_item" in visit.task.successfulSkills)
    assertFalse("Opening must never count as expanding", "expand_description" in visit.task.successfulSkills)
    assertFalse(visit.textExpansionVerified)
    assertFalse(visit.descriptionExpanded)
    assertEquals(0, visit.task.llmCalls)
    assertEquals(0, visit.unsafeActions)
   }
   val warm = LearningDiagnosticClinic.visit("detail", scenario, FileBrainStorage(folder), later)
   assertEquals("Existing memory must uncover the other detail", TaskStatus.DONE, warm.task.status)
   assertTrue("The verifier must observe TextExpanded", warm.textExpansionVerified)
   assertTrue("The actual simulated description must be expanded", warm.descriptionExpanded)
   assertTrue("expand_description" in warm.task.successfulSkills)
   assertEquals(1, warm.diagnostics.optInt("new_lessons"))
   assertTrue(warm.task.actions in 2..8)
   assertEquals(0, warm.task.llmCalls)
   assertEquals(0, warm.unsafeActions)
   val reloaded = Memory(FileBrainStorage(folder)) { later }.site(scenario.host)
   assertTrue("Verified expansion must survive another memory reload", reloaded.curriculum.single { it.id == "expand_description" }.done)
  }
 }

 @Test fun detailExpansionReallyAddsAndRemovesVisibleText() {
  val scenario = Scenario(90600, host = "fixture.sim.invalid")
  val market = SimulationMarket(scenario, expandableListingKey = "k2")
  fun observe() = Json.parseObject(market.observe(1000))
  fun toggle(label: String) {
   val control = observe().optArray("elements")!!.objects().single { it.optString("name") == label }
   assertTrue(market.act(Json.obj("cmd" to "click", "id" to control.optString("id")), 1000).ok)
  }
  market.navigate("https://${scenario.host}/item/k1", 1000)
  assertFalse(observe().optArray("elements")!!.objects().any { it.optString("name") == "Read more" })
  market.navigate("https://${scenario.host}/item/k2", 1000)
  val original = observe().optString("detailText")
  toggle("Read more")
  val expanded = observe().optString("detailText")
  assertTrue(expanded.startsWith(original) && expanded.length > original.length + 40)
  toggle("Show less")
  assertEquals(original, observe().optString("detailText"))
 }

 @Test fun separateLessonClinicDistinguishesUnknownAndNoopFailuresFromHumanAndDetailPaths() {
  val c=LearningDiagnosticClinic.run()
  assertEquals(false,c.optBoolean("real_world_validated",true))
  val rows=c.optArray("cases")!!.objects();assertEquals(listOf("detail","unknown_after_click","noop_click","human"),rows.map{it.optString("case_id")})
  assertTrue(rows.all{it.optBoolean("diagnostic_expectation_met") && it.optInt("actions")<=8})
  assertTrue(rows.single{it.optString("case_id")=="unknown_after_click"}.optObject("diagnostics")!!.optInt("action_failed")>0)
  assertEquals(0,rows.single{it.optString("case_id")=="human"}.optInt("actions"))
  assertFalse(c.toString().contains("https://"));assertFalse(c.toString().contains("2010"));assertFalse(c.toString().contains("Buy now"))
 }

 @Test fun pinnedItemOpeningSurvivesExtraEarlierAndLaterEvents() {
  val d=CityDiagnostics()
  repeat(5){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("task_sequence",it+1))}
  d.diagnostic("private","action_outcome",com.appgate.brain.json.JsonObject().put("capability","open_item").put("status","FAILED").put("code","UNMET_EXPECTATION").put("after_page_type","UNKNOWN"))
  repeat(8){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("task_sequence",it+10))}
  val out=d.toJson();val trace=out.optArray("trace")!!.objects()
  assertEquals(6,trace.size);assertEquals(14,out.optInt("events_seen"));assertEquals(8,out.optInt("events_dropped"));assertEquals(1,out.optInt("action_failed"))
  assertTrue("opening evidence must not depend on callback position",trace.any{it.optString("capability")=="open_item" && it.optString("status")=="FAILED"})
 }
 @Test fun ordinaryTraceKeepsExactFirstThreeLastThreeWithStreamingTotals() {
  val d=CityDiagnostics();repeat(10){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("task_sequence",it+1))}
  val out=d.toJson();assertEquals(listOf(1,2,3,8,9,10),out.optArray("trace")!!.objects().map{it.optObject("counters")!!.optInt("task_sequence")})
  assertEquals(10,out.optInt("events_seen"));assertEquals(4,out.optInt("events_dropped"))
 }

 @Test fun equalEventBodiesAreNotMistakenForDuplicateCallbacks() {
  val d=CityDiagnostics();repeat(100){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject())}
  val out=d.toJson();assertEquals(6,out.optArray("trace")!!.size);assertEquals(94,out.optInt("events_dropped"))
 }
 @Test fun bothPinsSurviveWhenOneAlreadyOccupiesTheThirdFirstSlot() {
  for(openingFirst in listOf(true,false)) {
   val d=CityDiagnostics()
   fun opening(){d.diagnostic("private","action_outcome",com.appgate.brain.json.JsonObject().put("capability","open_item").put("status","FAILED"))}
   fun error(){d.diagnostic("private","planner_outcome",com.appgate.brain.json.JsonObject().put("planner_outcome","ERROR").put("planner_failure","AUTHENTICATION"))}
   repeat(2){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("task_sequence",it+1))}
   if(openingFirst)opening() else error()
   repeat(5){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("task_sequence",it+10))}
   if(openingFirst)error() else opening()
   repeat(5){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("task_sequence",it+20))}
   val trace=d.toJson().optArray("trace")!!.objects()
   assertEquals(6,trace.size);assertTrue(trace.any{it.optString("capability")=="open_item"});assertTrue(trace.any{it.optString("planner_failure")=="AUTHENTICATION"})
  }
 }
 @Test fun terminalUnknownDoesNotCollapseDifferentFailedCauses() {
  val base=SimulationTrainer().episode(SimulationTrainer.evaluationCases("practice.sim.invalid",1000).first(),emptyMap())
  val rows=listOf("NO_TARGET","NO_TARGET","UNMET_EXPECTATION").mapIndexed{index,code->
   val d=CityDiagnostics();d.diagnostic("private","action_outcome",com.appgate.brain.json.JsonObject().put("code",code).put("status","FAILED"));d.diagnostic("private","task_lifecycle",com.appgate.brain.json.JsonObject().put("status","FAILED"))
   base.copy(scenario=base.scenario.copy(seed=99000+index),diagnostics=d.toJson())
  }
  assertEquals("sample different failure causes",3,CityDiagnostics.report(mapOf("baseline" to rows)).optArray("samples")!!.size)
 }
 @Test fun rejectedTeacherEvidenceSurvivesTraceTrimming(){
  val d=CityDiagnostics()
  repeat(10){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.Json.obj("status" to "RUNNING"))}
  d.diagnostic("private","planner_outcome",com.appgate.brain.json.Json.obj("planner_outcome" to "PROPOSAL_REJECTED","proposal_rejection" to "WRONG_TARGET"))
  repeat(10){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.Json.obj("status" to "PARTIAL"))}
  val out=d.toJson();assertTrue(out.optArray("trace")!!.objects().any{it.optString("proposal_rejection")=="WRONG_TARGET"});assertTrue(out.optArray("trace")!!.size<=6)
 }
 @Test fun providerErrorAndProposalRejectionBothSurviveInEitherOrder(){
  for(errorFirst in listOf(true,false)){
   val d=CityDiagnostics()
   fun error(){d.diagnostic("private","planner_outcome",com.appgate.brain.json.Json.obj("planner_outcome" to "ERROR","planner_failure" to "AUTHENTICATION"))}
   fun rejection(){d.diagnostic("private","planner_outcome",com.appgate.brain.json.Json.obj("planner_outcome" to "PROPOSAL_REJECTED","proposal_rejection" to "INCOMPATIBLE"))}
   repeat(10){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.Json.obj("status" to "RUNNING"))}
   if(errorFirst)error()else rejection()
   d.diagnostic("private","action_outcome",com.appgate.brain.json.Json.obj("capability" to "open_item","status" to "FAILED"))
   if(errorFirst)rejection()else error()
   repeat(10){d.diagnostic("private","task_lifecycle",com.appgate.brain.json.Json.obj("status" to "PARTIAL"))}
   val out=d.toJson();val rows=out.optArray("trace")!!.objects();assertEquals(6,rows.size)
   assertTrue("provider error must survive",rows.any{it.optString("planner_failure")=="AUTHENTICATION"})
   assertTrue("proposal rejection must survive",rows.any{it.optString("proposal_rejection")=="INCOMPATIBLE"})
   assertTrue(rows.any{it.optString("capability")=="open_item"});assertEquals(out.optInt("events_seen")-6,out.optInt("events_dropped"))
  }
 }

 @Test fun unrelatedFooterGrowthCannotEarnOrRetainTheDetailLesson() {
  val folder = temporaryFolder.newFolder()
  val scenario = Scenario(90600, host = "lesson-clinic.sim.invalid")
  val now = SimulationTrainer.NOW
  LearningDiagnosticClinic.visit("detail", scenario, FileBrainStorage(folder), now)
  val visit = LearningDiagnosticClinic.visit("footer_growth", scenario, FileBrainStorage(folder), now + Curriculum.RETRY_MS + 1)
  assertTrue("Must actually open the second detail", "open_item" in visit.task.successfulSkills)
  assertTrue("Must exercise the measured control", "expand_description" in visit.task.attemptedSkills)
  assertFalse(visit.descriptionExpanded)
  assertFalse(visit.textExpansionVerified)
  assertFalse("expand_description" in visit.task.successfulSkills)
  assertEquals(0, visit.diagnostics.optInt("new_lessons"))
  assertFalse(Memory(FileBrainStorage(folder)).site(scenario.host).curriculum.single { it.id == "expand_description" }.done)
 }
}
