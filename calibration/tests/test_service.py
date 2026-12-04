import importlib.util, pathlib, tempfile, unittest, threading, urllib.request, urllib.error, json
spec=importlib.util.spec_from_file_location('pi',pathlib.Path(__file__).parents[1]/'audio'/'pi_service.py');pi=importlib.util.module_from_spec(spec);spec.loader.exec_module(pi)
def sessions():
    return [{'id':label,'label':label,'status':'complete','excluded':False,'duration':30,'microphone':'test-only fixture','source':'pi','points':[{'time':i*1000,'instant':v,'smoothed':v,'ready':i>=3} for i in range(30)]} for label,v in [('quiet',8),('moderate',20),('loud',40)]]
class ServiceTest(unittest.TestCase):
    def test_measurement_window(self):
        self.assertEqual(pi.bytes_level([132,124]),16);self.assertEqual(pi.bytes_level([128]*2048),0)
        w=pi.Processor();values=[]
        for t in range(0,4100,100):
            p=w.push([132,124],t)
            if p:values.append(p)
        self.assertEqual([p['ready'] for p in values],[False,False,False,True,True]);self.assertFalse(w.push([0,0],5000)['ready'])
    def test_validation_statistics_and_config_approval(self):
        with tempfile.TemporaryDirectory() as folder:
            c=pi.Calibration(folder)
            with self.assertRaises(ValueError):c.save({'yellow':10,'red':17,'revision':0})
            c.sessions=sessions();r=pi.analyze(c.sessions,14,30);self.assertEqual(r['balancedAccuracy'],1)
            for y,red in [(17,10),(-1,3),(2,2),(1.5,20),(True,20)]:
                with self.assertRaises(ValueError):pi.thresholds(y,red)
            config=c.save({'yellow':14,'red':30,'revision':0});self.assertEqual(config['source'],'raspberry-pi-calibration');self.assertEqual(config['measurementScale'],'quietspace-rms-x500');self.assertEqual(len(c.versions()),1)
            pathlib.Path(folder,'invalid.json').write_text(json.dumps({'yellowThreshold':10,'redThreshold':17,'source':'laptop'}));self.assertEqual(len(c.versions()),1)
            c.edit({'id':'quiet','action':'exclude'})
            with self.assertRaises(ValueError):c.save({'yellow':14,'red':30,'revision':0})
            restored=c.write_config(14,30,{'restoredFrom':config['configurationVersion']});self.assertNotEqual(config['configurationVersion'],restored['configurationVersion']);self.assertEqual(len(c.versions()),2)
    def test_edits_are_recorded_data_only(self):
        with tempfile.TemporaryDirectory() as folder:
            c=pi.Calibration(folder);c.sessions=sessions();c.edit({'id':'quiet','label':'moderate','split':15});self.assertEqual(len(c.sessions),4);self.assertEqual(len(c.sessions[0]['points']),15);self.assertEqual(len(c.sessions[-1]['points']),15)
            with self.assertRaises(ValueError):c.edit({'id':'quiet','label':'quiet','split':100})
    def test_history_persists_and_deletes_only_selected_recording(self):
        with tempfile.TemporaryDirectory() as folder:
            c = pi.Calibration(folder)
            initial = sessions()
            for record in initial:
                record.update(roomId=1, roomName='Room 232', deviceId=4, deviceName='Pi', sessionId='fixture')
            c.store_history(initial)
            approved = c.save({'yellow':14,'red':30,'revision':0})
            self.assertEqual(pi.execute(c, 'disconnect')[1], 200)
            reopened = pi.Calibration(folder)
            self.assertEqual([r['id'] for r in reopened.sessions], ['quiet','moderate','loud'])
            self.assertEqual(reopened.sessions[0]['statistics']['mean'], 8)
            self.assertEqual(reopened.sessions[0]['roomName'], 'Room 232')
            reopened.edit({'id':'moderate','action':'delete'})
            reopened = pi.Calibration(folder)
            self.assertEqual([r['id'] for r in reopened.sessions], ['quiet','loud'])
            self.assertEqual(reopened.versions()[0]['configurationVersion'], approved['configurationVersion'])
            self.assertEqual(reopened.history_path.stat().st_mode & 0o777, 0o600)

    def test_authenticated_same_origin_service_rejects_laptop_writes(self):
        with tempfile.TemporaryDirectory() as folder:
            server=pi.Server(('127.0.0.1',0),pi.Handler);server.token='unit-test-token-only';host='127.0.0.1:'+str(server.server_port);server.allowed_hosts={host};server.calibration=pi.Calibration(folder)
            threading.Thread(target=server.serve_forever,daemon=True).start()
            def call(path,body=None,token=True,origin=None):
                headers={'Content-Type':'application/json'}
                if token:headers['Authorization']='Bearer '+server.token
                if origin:headers['Origin']=origin
                request=urllib.request.Request('http://'+host+path,data=json.dumps(body).encode() if body is not None else None,headers=headers)
                try:
                    with urllib.request.urlopen(request) as response:return response.status,json.load(response)
                except urllib.error.HTTPError as error:return error.code,json.load(error)
            try:
                self.assertEqual(call('/api/configs',token=False)[0],401);self.assertEqual(call('/api/configs',origin='http://evil.invalid')[0],403)
                self.assertEqual(call('/api/approve',{'mode':'laptop','yellow':10,'red':17})[0],400);self.assertEqual(call('/api/approve',{'mode':'pi','yellow':10,'red':17,'revision':0})[0],400)
                server.calibration.sessions=sessions();status,config=call('/api/approve',{'mode':'pi','yellow':14,'red':30,'revision':0});self.assertEqual(status,201)
                self.assertEqual(call('/api/configs/'+config['configurationVersion'])[1]['yellowThreshold'],14)
                self.assertEqual(call('/api/restore',{'mode':'pi','version':config['configurationVersion']})[0],201)
                self.assertEqual(call('/api/reset',{'mode':'pi'})[0],200);self.assertEqual(server.calibration.sessions,[]);self.assertEqual(len(call('/api/configs')[1]),2)
            finally:server.shutdown();server.server_close()
if __name__=='__main__':unittest.main()
