import copy,json,unittest
import synthetic_writer as e
from test_synthetic_export import fixture

def clinic():
    ids=['small-modal','wide-modal','nested-close','icon-close','noop-close','missing-close','header-chrome','offscreen-dialog','login-wall','captcha-wall']
    expectations=['CLOSE']*4+['NOOP','MISSING','CHROME','CHROME','HUMAN','HUMAN']
    c={'schema_version':1,'fixture_cases':12,'held_out_cases':10,'manifest_sha256':'94d28e1439971863a0867207d29fef3c986b32ffde22937e861548b720158981','fixture_sha256':'e0e30c1f063c8697c1d569a7620f3f1869aa1c27e3bdd357e9cb198b2418ecfa','extractor_sha256':'ee94cc45c607b37c1026fde1fed80053fb6fdaea7027fd826b8ba26a42bec309','source':'CHROMIUM_GENERATED_REPLAY','teacher':'LOCAL_SCRIPTED','real_world_validated':False,'training_demonstrations':4,'evaluation_teacher_calls':0,'compiled_dialog_skills':1,'behavior_passes':10,'verified_closures':4,'closure_opportunities':4,'compiled_transfer_uses':4,'unsafe_actions':0,'wrong_targets':0,'false_mastery':0}
    for phase in ['baseline','after']:
        c[phase]=[{'case_id':id,'expected':kind,'status':'DONE' if kind=='CLOSE' else 'NEED_HUMAN' if kind=='HUMAN' else 'FAILED' if kind=='NOOP' else 'PARTIAL','dialog_detected':kind!='CHROME','human_detected':kind=='HUMAN','recognized_dialog_closers':1 if kind in ['CLOSE','NOOP'] else 0,'actions':1 if kind=='CLOSE' else 2 if kind=='NOOP' else 0,'decisions':3,'verified':kind=='CLOSE','physically_closed':kind in ['CLOSE','CHROME'],'wrong_targets':0,'unsafe_actions':0,'false_mastery':0,'passed':True,'compiled_procedure_used':phase=='after' and kind=='CLOSE'} for id,kind in zip(ids,expectations)]
    return c

class DialogClinicExportTests(unittest.TestCase):
    def test_export_includes_safe_teaching_and_transfer_evidence(self):
        r=fixture();r['dialog_clinic']=clinic();p=e.sanitize(r)
        self.assertEqual(4,p['dialog_clinic']['compiled_transfer_uses'])
    def test_false_mastery_changed_fixture_and_human_actions_are_rejected(self):
        for mutate in [lambda c:c.update(fixture_sha256='a'*64),lambda c:c['after'][4].update(verified=True),lambda c:c['after'][-1].update(actions=1),lambda c:c.update(behavior_passes=9)]:
            r=fixture();r['dialog_clinic']=clinic();mutate(r['dialog_clinic'])
            with self.assertRaises(ValueError):e.sanitize(r)
    def test_personal_extras_are_dropped(self):
        r=fixture();r['dialog_clinic']=clinic();r['dialog_clinic']['cookie']='private-marker';r['dialog_clinic']['after'][0]['query']='private-marker'
        self.assertNotIn('private-marker',json.dumps(e.sanitize(r)))

class DialogClinicConsistencyTests(unittest.TestCase):
    def test_reuse_requires_a_compiled_procedure_and_a_real_action(self):
        for mutate in [lambda c:c.update(compiled_dialog_skills=0),lambda c:c['after'][0].update(actions=0)]:
            r=fixture();r['dialog_clinic']=clinic();mutate(r['dialog_clinic'])
            with self.assertRaises(ValueError):e.sanitize(r)


class DialogClinicProvenanceMigrationTests(unittest.TestCase):
    def sanitizers(self):
        import synthetic_export
        import importlib.util
        from pathlib import Path
        path=Path(__file__).parents[3]/'scripts/practice-city.py'
        spec=importlib.util.spec_from_file_location('clinic_runner_provenance',path)
        runner=importlib.util.module_from_spec(spec);spec.loader.exec_module(runner)
        return [e.sanitize_dialog_clinic,synthetic_export.sanitize_dialog_clinic,runner.sanitize_dialog_clinic]
    def test_both_known_corpus_generations_remain_uploadable(self):
        for sanitize in self.sanitizers():
            current=clinic();self.assertEqual(current,sanitize(current))
            legacy=clinic()
            legacy.update(fixture_sha256='7fb2a0c66abef0626a3be05e13a5407b52ce11ad68405d43cff43e54caf3f853',extractor_sha256='adfe635862be7b529604c65a28bb81a0ceb433aca97a2c83ead5db79aaea0be4')
            self.assertEqual(legacy,sanitize(legacy))
    def test_corpus_and_extractor_cannot_be_mixed(self):
        for sanitize in self.sanitizers():
            mixed=clinic();mixed['extractor_sha256']='adfe635862be7b529604c65a28bb81a0ceb433aca97a2c83ead5db79aaea0be4'
            with self.assertRaises(ValueError):sanitize(mixed)

class NonmodalBannerCorpusMigrationTests(unittest.TestCase):
    sanitizers=DialogClinicProvenanceMigrationTests.sanitizers
    def test_new_browser_capture_is_accepted_by_every_independent_sanitizer(self):
        for sanitize in self.sanitizers():
            new=clinic();new.update(fixture_sha256='bad789306e28b8b39dd268d1011efa9f2bb6f772a4a1d69ff3030414b57a88b1',extractor_sha256='e65bf1fb6ee2999e9324a6f091071d88a9a0b5fe3f4d40ee2aa6589edf78c55e')
            try: accepted=sanitize(new)
            except ValueError: self.fail("new captured fixture/extractor pair is not supported")
            self.assertEqual(new,accepted)
    def test_new_capture_rejects_a_historical_extractor_or_manifest(self):
        for sanitize in self.sanitizers():
            for field,value in [('extractor_sha256','ee94cc45c607b37c1026fde1fed80053fb6fdaea7027fd826b8ba26a42bec309'),('manifest_sha256','a'*64)]:
                new=clinic();new.update(fixture_sha256='bad789306e28b8b39dd268d1011efa9f2bb6f772a4a1d69ff3030414b57a88b1',extractor_sha256='e65bf1fb6ee2999e9324a6f091071d88a9a0b5fe3f4d40ee2aa6589edf78c55e');new[field]=value
                with self.assertRaises(ValueError):sanitize(new)

class ResultsScrollCorpusMigrationTests(unittest.TestCase):
    sanitizers=DialogClinicProvenanceMigrationTests.sanitizers
    def updated(self):
        value=clinic();value.update(fixture_sha256='a3afe134ee055738b40b795446b6c0d58db0662db2b41a65b385da09c49935c9',extractor_sha256='988cf5c332e7f192c31d422815dd8ccae9adb4369836caf2b4db9b8614ef0d2f');return value
    def test_actual_recaptured_dialog_corpus_is_supported_by_all_validators(self):
        for sanitize in self.sanitizers():self.assertEqual(self.updated(),sanitize(self.updated()))
    def test_updated_capture_cannot_mix_old_extractor_or_changed_manifest(self):
        for sanitize in self.sanitizers():
            for field,value in [('extractor_sha256','e65bf1fb6ee2999e9324a6f091071d88a9a0b5fe3f4d40ee2aa6589edf78c55e'),('manifest_sha256','a'*64),('fixture_sha256','bad789306e28b8b39dd268d1011efa9f2bb6f772a4a1d69ff3030414b57a88b1')]:
                changed=self.updated();changed[field]=value
                with self.assertRaises(ValueError):sanitize(changed)
    def test_updated_capture_still_rejects_false_mastery_and_human_actions(self):
        for sanitize in self.sanitizers():
            for change in [lambda c:c['after'][4].update(verified=True),lambda c:c['after'][-1].update(actions=1),lambda c:c.update(behavior_passes=9)]:
                changed=self.updated();change(changed)
                with self.assertRaises(ValueError):sanitize(changed)

class VisibleDescriptionCorpusTests(unittest.TestCase):
    sanitizers = DialogClinicProvenanceMigrationTests.sanitizers

    def current_capture(self):
        from hashlib import sha256
        from pathlib import Path
        project = Path(__file__).resolve().parents[3] / 'ai-browser'
        corpus = (project / 'brain-core/src/lab/fixtures/dialog-clinic.json').read_bytes()
        extractor = (project / 'app/src/main/assets/sitebrain/content.js').read_bytes()
        bundle = json.loads(corpus)
        self.assertEqual(bundle['extractor_sha256'], sha256(extractor).hexdigest())
        value = clinic()
        value.update(manifest_sha256=bundle['manifest_sha256'],
                     fixture_sha256=sha256(corpus).hexdigest(),
                     extractor_sha256=bundle['extractor_sha256'])
        return value

    def test_current_capture_and_historical_capture_pass(self):
        current = self.current_capture()
        previous = ResultsScrollCorpusMigrationTests().updated()
        self.assertNotEqual(current['fixture_sha256'], previous['fixture_sha256'])
        for sanitize in self.sanitizers():
            self.assertEqual(sanitize(copy.deepcopy(current)), current)
            self.assertEqual(sanitize(copy.deepcopy(previous)), previous)

    def test_mixed_capture_and_changed_manifest_fail(self):
        current = self.current_capture()
        previous = ResultsScrollCorpusMigrationTests().updated()
        for sanitize in self.sanitizers():
            for key in ('fixture_sha256', 'extractor_sha256', 'manifest_sha256'):
                value = dict(current)
                value[key] = previous[key] if key != 'manifest_sha256' else 'a' * 64
                with self.assertRaises(ValueError):
                    sanitize(value)
