/* Raspberry Pi calibration controller; capture and authorization stay in the Pi service. */
(()=>{
 const A=CalibrationAnalysis,$=id=>document.getElementById(id),names={quiet:'Quiet / Baseline',moderate:'Moderate Conversation',loud:'Excessive Noise'},colors={quiet:'#83ec8d',moderate:'#ffda54',loud:'#f36577'};
 let sessions=[],current=null,live=[],suggested=null,approved=null,revision=0,connected=false,piToken='',poll=null,testing=false,operation=false;
 const fmt=x=>x===null||x===undefined?'—':Number(x).toFixed(1),clock=seconds=>`${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(Math.floor(seconds%60)).padStart(2,'0')}`;
 const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!==undefined)n.textContent=text;if(cls)n.className=cls;return n;};
 function feedback(message,error=false){$('feedback').textContent=message;$('feedback').classList.toggle('error',error);}
 const azure = !!document.querySelector('meta[name="quietspace-calibration-relay"]');
 const relayBase = '/api/calibration';
 let recordingHistory = [], pairedDevice = null;
 let relaySession = '', heartbeat = null, refreshing = false, laptop = null, laptopTimer = null;
 const captureMode = $('captureMode');
 const laptopMode = () => azure && captureMode?.value === 'laptop';
 const relayHeaders = {'X-QuietSpace-Request':'1','Content-Type':'application/json'};

 async function request(url, options) {
  const response = await fetch(url, {signal:AbortSignal.timeout(6500),...options});
  if (response.status === 204) return null;
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Error(data.error || data.message || 'Pi service unavailable.');
  return data;
 }

 async function api(path, body) {
  if (laptopMode()) return laptopOperation(path, body);
  if (azure) {
   if (!relaySession) throw Error('Pair with the Pi first.');
   if (path === 'edit' || path === 'reset') invalidate();
   const activeSession = relaySession;
   const result = await request(relayBase + '/sessions/' + activeSession + '/command', {
    method:'POST', headers:relayHeaders, body:JSON.stringify({operation:path,body})
   });
   if (relaySession !== activeSession) throw Error('Calibration session ended.');
   return result;
  }
  if (!piToken) throw Error('Connect with the Pi service access token first.');
  return request('/api/' + path, {
   method:body===undefined?'GET':'POST',
   headers:{Authorization:'Bearer '+piToken,'Content-Type':'application/json'},
   ...(body===undefined?{}:{body:JSON.stringify({...body,mode:'pi'})})
  });
 }

 async function loadHistory() {
  recordingHistory = await request(relayBase + '/history');
  render();
 }

 async function loadDevices() {
  const select = $('relayDevice');
  const selected = select.value;
  const devices = await request(relayBase + '/devices');
  select.replaceChildren(node('option',devices.length?'Select a room and device':'No Pis ready to pair'));
  select.firstChild.value = '';
  for (const device of devices) {
   const option = node('option',device.room_name + ' · ' + device.name);
   option.value = device.id;
   select.append(option);
  }
  if (devices.some(device => String(device.id) === selected)) select.value = selected;
 }

 async function loadTrustedDevices(preferred = $('trustedPi').value) {
  const select = $('trustedPi');
  const devices = await request(relayBase + '/trusted-devices');
  select.replaceChildren(node('option', devices.length ? 'Select a remembered Pi' : 'No remembered Pis'));
  select.firstChild.value = '';
  for (const device of devices) {
   const option = node('option', device.room_name + ' · ' + device.name + (device.online ? '' : ' · Offline'));
   option.value = device.id;
   select.append(option);
  }
  if (devices.some(device => String(device.id) === preferred)) select.value = preferred;
  else if (devices.length === 1) select.value = String(devices[0].id);
  updateControls();
 }

 function endRelay() {
  clearInterval(heartbeat);
  heartbeat = null;
  pairedDevice = null;
  if (relaySession) {
   fetch(relayBase + '/sessions/' + relaySession, {
    method:'DELETE', headers:relayHeaders, keepalive:true
   }).catch(() => {});
   relaySession = '';
  }
 }

 function finishLaptop(error) {
  clearTimeout(laptopTimer);
  laptop?.stop();
  if (!current || current.source !== 'laptop') return;
  current.status = error ? 'interrupted' : 'complete';
  if (error) current.error = error.message;
  sessions.push(current);
  current = null;
  revision++;
 }

 async function laptopOperation(path, body) {
  if (path === 'data') return {current,sessions,revision};
  if (path === 'stop') { finishLaptop(); return {stopped:true}; }
  if (path === 'reset') { finishLaptop(); sessions=[]; revision++; return {reset:true}; }
  if (path === 'start') {
   const startTime = performance.now();
   current = {id:crypto.randomUUID(),source:'laptop',label:body.label,duration:0,
    points:[],excluded:!!body.testing,status:'recording'};
   revision++;
   try {
    const microphone = await laptop.start(point => {
     if (!current) return;
     current.duration = (point.time - startTime) / 1000;
     current.points.push({...point,time:point.time - startTime});
    }, finishLaptop);
    if (current) laptopTimer = setTimeout(() => finishLaptop(), body.duration * 1000);
    return {microphone};
   } catch (error) {
    finishLaptop(error);
    throw error;
   }
  }
  if (path === 'edit') {
   const recording = sessions.find(item => item.id === body.id);
   if (!recording) throw Error('Session not found.');
   if (body.action === 'delete') sessions = sessions.filter(item => item !== recording);
   else if (body.action === 'exclude') recording.excluded = !recording.excluded;
   else {
    if (body.split !== null && body.split !== undefined) {
     const split = body.split * 1000;
     const left = recording.points.filter(point => point.time < split);
     const right = recording.points.filter(point => point.time >= split);
     if (!left.length || !right.length) throw Error('Both split segments need observations.');
     sessions.push({...recording,id:crypto.randomUUID(),label:body.label,
      duration:recording.duration-body.split,points:right.map(point => ({...point,time:point.time-split}))});
     recording.points = left;
     recording.duration = body.split;
    }
    recording.label = body.label;
   }
   revision++;
   return {updated:true};
  }
  throw Error('Approved configurations are only available in Raspberry Pi Mode.');
 }

 async function pollRecording() {
  if (refreshing || operation) return;
  refreshing = true;
  const activeSession = relaySession;
  try { await refreshPi(); }
  catch (error) { if (relaySession === activeSession) await failCapture(error); }
  finally { refreshing = false; }
 }

 function thresholds(){if(!$('yellow').value.trim()||!$('red').value.trim())throw Error('Both thresholds are required.');return A.validate(Number($('yellow').value),Number($('red').value));}
 function invalidate(){approved=null;$('export').disabled=true;$('apply').disabled=true;$('approvalState').textContent='Review and approve changed thresholds before saving. Exports do not change monitoring settings.';}
 function setConnection(text,on){$('connection').textContent='● '+text;$('connection').classList.toggle('connected',on);}
 function selectSession(){return sessions.find(s=>s.id===$('selectedSession').value);}
 function canApply(){
  return azure && !!relaySession && connected && !laptopMode() && !current && !operation &&
   approved?.schemaVersion === 1 && approved.source === 'raspberry-pi-calibration' &&
   approved.measurementScale === 'quietspace-rms-x500' && typeof approved.configurationVersion === 'string' &&
   /^[A-Za-z0-9_-]{1,100}$/.test(approved.configurationVersion) &&
   Number.isInteger(approved.yellowThreshold) && Number.isInteger(approved.redThreshold) &&
   approved.yellowThreshold >= 0 && approved.yellowThreshold < approved.redThreshold && approved.redThreshold <= 500;
 }
 function updateControls(){const busy=!!current||operation;$('start').disabled=busy||!connected;$('stop').disabled=!current||operation;for(const id of ['testType','duration','microphone','location'])$(id).disabled=operation||!!current;for(const id of ['retry','resetTest','edit','exclude','analyze','resetAll','restoreVersion'])$(id).disabled=busy||id==='restoreVersion'&&(!connected||!$('versions').value);$('liveTest').disabled=operation||!!current&&!testing||!connected;$('liveTest').textContent=current&&testing?'Stop Live Test':'Test Adjusted Thresholds';$('approve').disabled=busy||!connected||!suggested||laptopMode();$('export').disabled=busy||!approved;$('apply').disabled=!canApply();$('versions').disabled=busy||!connected||laptopMode();$('connectPi').disabled=busy||!!relaySession;if(azure){$('reconnectPi').disabled=busy||!!relaySession||!$('trustedPi').value;$('forgetPi').disabled=busy||!$('trustedPi').value;}if(captureMode)captureMode.disabled=busy;for(const button of $('sessionRows').querySelectorAll('[data-delete-recording]'))button.disabled=busy||!connected;$('disconnectPi').hidden=!relaySession;$('targetDuration').textContent='/ '+clock(Number($('duration').value));}
 function showPoint(p){if(!p)return;$('instantValue').textContent=p.instant;$('averageValue').textContent=p.smoothed;$('liveValue').textContent=p.smoothed;$('levelMeter').value=p.smoothed;$('warmup').textContent=p.ready?'Full three-second window · relative level, not dB':'Warming up — incomplete window excluded from analysis';try{const t=thresholds(),label=A.classify(p.smoothed,t.yellow,t.red);$('classification').textContent=`Target classification: ${label==='quiet'?'Green':label==='moderate'?'Yellow':'Red'} · yellow ${t.yellow} / red ${t.red}${p.ready?'':' · warming up'}`;$('classification').style.color=colors[label];}catch(e){$('classification').textContent=e.message;}}
 function render(){const selected=$('selectedSession').value;$('sessionRows').replaceChildren();$('selectedSession').replaceChildren(node('option','Select a recording'));$('selectedSession').firstChild.value='';$('statistics').replaceChildren();
  const historical = azure && !laptopMode() ? recordingHistory.filter(item => item.deviceId !== pairedDevice) : [];
  const visible = [...sessions, ...historical];
  $('sessionEmpty').hidden=visible.length>0;
  $('sessionCount').textContent=`(${visible.length})`;
  for(const [i,s] of visible.entries()){const st=s.points ? A.stats(s.points) : s.statistics,row=node('tr',undefined,s.excluded?'excluded':'');row.dataset.session=s.id;for(const value of [i+1,names[s.label]+(s.excluded?' · excluded':'')+(s.status!=='complete'?' · '+s.status:''),[s.roomName,s.deviceName].filter(Boolean).join(' · ')||s.microphone||'—',s.startedAt?new Date(s.startedAt).toLocaleString():'—',clock(s.duration),fmt(st?.mean),fmt(st?.min),fmt(st?.max)])row.append(node('td',value));const action=node('td'),button=node('button','✎');button.setAttribute('aria-label','Edit '+names[s.label]+' recording '+(i+1));button.onclick=()=>{$('selectedSession').value=s.id;edit();};const remove = node('button','Delete');
   const editable = sessions.includes(s);
   remove.dataset.deleteRecording = s.id;
   remove.disabled = !!current || operation || !connected || !editable;
   remove.onclick = guarded(async () => {
    if (!confirm('Delete this recording?')) return;
    const data = await editAction({id:s.id,action:'delete'});
    if (!data.storageError) feedback('Recording deleted.');
   });
   if (editable) action.append(button,remove);
   else action.textContent = 'Pair this Pi to edit';
   row.append(action);$('sessionRows').append(row);
   if (editable) {
    const opt=node('option',`${i+1}. ${names[s.label]} · ${clock(s.duration)}${s.excluded?' · excluded':''}`);opt.value=s.id;$('selectedSession').append(opt);
   }
   const article=node('article');article.append(node('strong',`${i+1}. ${names[s.label]} — ${s.status}${s.excluded?' (excluded)':''}`));if(st?.count){const dl=node('dl');for(const [key,value] of [['Mean',fmt(st.mean)],['Minimum',st.min],['Maximum',st.max],['Median',fmt(st.median)],['5th percentile',fmt(st.p05)],['95th percentile',fmt(st.p95)],['Std. deviation',fmt(st.sd)],['Valid readings',st.count],['Duration',s.duration.toFixed(1)+'s']]){const field=node('div');field.append(node('dt',key),node('dd',value));dl.append(field);}article.append(dl);}else article.append(node('p','No full-window readings yet. Repeat a longer test.'));if(s.error)article.append(node('p',s.error,'error'));$('statistics').append(article);
  }
  $('selectedSession').value=sessions.some(s=>s.id===selected)?selected:sessions.at(-1)?.id||'';for(const label of A.labels){const points=sessions.filter(s=>s.label===label&&!s.excluded&&s.status==='complete').flatMap(s=>s.points);$(label+'Mean').textContent=fmt(A.stats(points)?.mean);}renderAccuracy();updateControls();draw();
 }
 function renderAccuracy(){const container=$('accuracy');container.replaceChildren();try{const t=thresholds(),result=A.evaluate(sessions,t.yellow,t.red);if(!result.categories.some(c=>c.count)){container.append(node('p','Record samples to evaluate classification accuracy.'));return;}container.append(node('p',`Balanced classification accuracy: ${(result.balancedAccuracy*100).toFixed(1)}%`,'accuracy-score'));const table=node('table');const head=node('tr');for(const label of ['Condition','Correct','Wrong','Accuracy'])head.append(node('th',label));table.append(head);for(const c of result.categories){const tr=node('tr');for(const v of [c.label,`${c.correct}/${c.count}`,c.incorrect,c.count?(c.accuracy*100).toFixed(1)+'%':'—'])tr.append(node('td',v));table.append(tr);}container.append(table);}catch(e){container.append(node('p',e.message,'error'));}showPoint(live.at(-1));draw();}
 function draw(){const canvas=$('graph'),rect=canvas.getBoundingClientRect();if(!rect.width)return;const dpr=devicePixelRatio||1;canvas.width=rect.width*dpr;canvas.height=190*dpr;const ctx=canvas.getContext('2d');ctx.scale(dpr,dpr);const w=rect.width,h=190,left=40,right=w-12,top=12,bottom=h-25;const end=live.at(-1)?.time||30000,start=Math.max(0,end-30000),span=Math.max(30000,end-start);let t;try{t=thresholds();}catch{t={yellow:10,red:17};}const ymax=Math.max(30,t.red*1.3,...live.map(p=>p.instant*1.2));const x=time=>left+(time-start)/span*(right-left),y=v=>bottom-v/ymax*(bottom-top);ctx.font='10px Arial';ctx.textAlign='right';for(let i=0;i<=4;i++){const value=ymax*i/4;ctx.strokeStyle='#6279a433';ctx.beginPath();ctx.moveTo(left,y(value));ctx.lineTo(right,y(value));ctx.stroke();ctx.fillStyle='#adbee2';ctx.fillText(Math.round(value),left-8,y(value)+3);}for(const [value,color] of [[t.yellow,'#ffda5477'],[t.red,'#f3657777']]){ctx.setLineDash([4,5]);ctx.strokeStyle=color;ctx.beginPath();ctx.moveTo(left,y(value));ctx.lineTo(right,y(value));ctx.stroke();}ctx.setLineDash([]);for(const [key,color] of [['instant','#87b9fa88'],['smoothed','#83ec8d']]){ctx.beginPath();ctx.lineWidth=key==='smoothed'?2.5:1.5;ctx.strokeStyle=color;let previous=null;for(const p of live.filter(p=>p.time>=start)){if(previous&&p.time-previous.time<=1500)ctx.lineTo(x(p.time),y(p[key]));else ctx.moveTo(x(p.time),y(p[key]));previous=p;}ctx.stroke();}ctx.fillStyle='#adbee2';ctx.textAlign='left';ctx.fillText(clock(start/1000),left,h-5);ctx.textAlign='right';ctx.fillText(clock(end/1000),right,h-5);}
 async function refreshPi(){const data=await api('data');if(data.revision!==revision){revision=data.revision;invalidate();}sessions=data.sessions;current=data.current;
  if (azure && pairedDevice && !data.storageError && sessions.every(s=>s.deviceId === pairedDevice && s.statistics)) {
   recordingHistory = recordingHistory.filter(item=>item.deviceId!==pairedDevice).concat(sessions.map(({points,...metadata})=>metadata));
  }if(current){live=current.points;showPoint(live.at(-1));$('elapsed').textContent=clock(current.duration);$('recordingProgress').value=current.duration;}else if(!operation){clearInterval(poll);poll=null;setConnection('Pi microphone stopped',false);$('recordingLabel').textContent='Recording complete · microphone released';const last=sessions.at(-1);if(last?.status==='interrupted'){$('recordingLabel').textContent='Recording interrupted';feedback(last.error||'Pi microphone capture was interrupted. Repeat this test.',true);}}render();if(data.storageError)feedback(data.storageError,true);return data;}
 async function start(isTest=false){if(operation||current||!connected)return;try{thresholds();}catch(e){feedback(e.message,true);return;}operation=true;testing=isTest;invalidate();if(!isTest){suggested=null;$('suggestedYellow').textContent=$('suggestedRed').textContent='—';}live=[];const duration=Number($('duration').value),label=$('testType').value;updateControls();feedback('Starting microphone…');
  try{const result=await api('start',{label,duration,location:$('location').value,device:$('microphone').value===''?null:Number($('microphone').value),testing:isTest});$('micInfo').textContent=result.microphone;await refreshPi();poll=setInterval(pollRecording,500);$('recordingProgress').max=duration;$('recordingLabel').textContent=(isTest?'Live classification: ':'Recording: ')+names[label];setConnection(laptopMode()?'Laptop mic connected':'Pi USB mic connected',true);feedback(isTest?'Live classification is excluded from calibration samples.':'Recording the selected condition.');}
  catch(e){await failCapture(e);}finally{operation=false;updateControls();}
 }
 async function stop(){if(!current)return;operation=true;updateControls();try{await api('stop',{});const data=await refreshPi();clearInterval(poll);poll=null;setConnection('Microphone stopped',false);$('recordingLabel').textContent='Recording complete · microphone released';if(!data.storageError)feedback('Recording stopped. Review the measured statistics or record the next condition.');invalidate();render();}finally{operation=false;updateControls();}}
 async function failCapture(e){endRelay();clearInterval(poll);poll=null;current=null;connected=laptopMode();invalidate();setConnection('Capture interrupted',false);feedback(e.message+' Repeat this interrupted recording.',true);render();}
 async function connect(reconnect = false) {
  if (operation || relaySession) return;
  operation = true;
  updateControls();
  try {
   const token = $('token').value.trim();
   if (azure) {
    const deviceId = Number($(reconnect ? 'trustedPi' : 'relayDevice').value);
    if (!deviceId) throw Error('Select the Pi room and device.');
    const remember = !reconnect && $('rememberPi').checked;
    $('token').value = '';
    $('rememberPi').checked = false;
    const path = reconnect ? '/trusted-devices/' + deviceId + '/reconnect' : '/pair';
    const pair = await request(relayBase + path, {
     method:'POST', headers:relayHeaders,
     body:reconnect ? undefined : JSON.stringify({deviceId,token,remember})
    });
    if (remember) loadTrustedDevices(String(deviceId)).catch(() => {});
    relaySession = pair.session;
    pairedDevice = deviceId;
    heartbeat = setInterval(async () => {
     const activeSession = relaySession;
     try { await request(relayBase + '/sessions/' + activeSession); }
     catch (error) { if (relaySession === activeSession) await failCapture(error); }
    }, 5000);
   } else {
    piToken = token;
   }
   const data = await api('status');
   connected = true;
   $('microphone').replaceChildren(node('option','Default Pi input'));
   $('microphone').firstChild.value = '';
   for (const device of data.devices) {
    const option = node('option',device.name);
    option.value = device.id;
    $('microphone').append(option);
   }
   await refreshPi();
   await versions();
   setConnection('Pi service connected',true);
   feedback('Connected to Pi capture service. Start Recording will open the microphone on the Pi.');
  } catch (error) {
   endRelay();
   connected = false;
   feedback(error.message,true);
   setConnection('Pi service unavailable',false);
  } finally {
   operation = false;
   updateControls();
  }
 }
 function clearMemory(){sessions=[];current=null;live=[];suggested=null;approved=null;revision=0;testing=false;$('suggestedYellow').textContent=$('suggestedRed').textContent='—';$('liveValue').textContent=$('instantValue').textContent=$('averageValue').textContent='—';$('elapsed').textContent='00:00';$('recordingProgress').value=0;$('levelMeter').value=0;$('recommendationNote').textContent='Record quiet, moderate and loud conditions before analyzing.';invalidate();render();}
 async function reset(){if(current)await stop();await api('reset',{});clearMemory();feedback('Session measurements and recommendations cleared. Approved Pi configuration history is retained.');}
 async function editAction(body){await api('edit',body);const data=await refreshPi();suggested=null;invalidate();render();return data;}
 function edit(){const s=selectSession();if(!s||current)return feedback('Select a completed recording first.',true);$('editLabel').value=s.label;$('splitAt').value='';$('splitAt').max=Math.floor(s.duration)-1;$('editDialog').showModal();}
 async function versions(){const values=await api('configs');$('versions').replaceChildren(node('option','Select an approved version'));$('versions').firstChild.value='';for(const v of values){const opt=node('option',`${v.configurationVersion} · ${v.yellowThreshold} / ${v.redThreshold}`);opt.value=v.configurationVersion;$('versions').append(opt);}updateControls();}
 function guarded(fn){return async()=>{try{await fn();}catch(e){feedback(e.message,true);}};}
 $('start').onclick=()=>start();$('stop').onclick=guarded(stop);$('connectPi').onclick=()=>connect();$('duration').onchange=updateControls;$('versions').onchange=updateControls;
 $('resetAll').onclick=guarded(async()=>{if(confirm('Clear all temporary recordings and recommendations?'))await reset();});
 async function resetCategory(){if(current)return;const selected=$('testType').value;for(const s of [...sessions].filter(s=>s.label===selected))await editAction({id:s.id,action:'delete'});feedback('Cleared '+names[selected]+' recordings.');}
 $('resetTest').onclick=guarded(resetCategory);$('retry').onclick=guarded(async()=>{if(sessions.some(s=>s.label===$('testType').value)&&!confirm('Replace recordings for this test condition?'))return;await resetCategory();await start();});$('another').onclick=()=>{const next=A.labels.find(l=>!sessions.some(s=>s.label===l&&s.status==='complete'&&!s.excluded));if(next)$('testType').value=next;$('testType').focus();document.querySelector('.controls').scrollIntoView({behavior:'smooth'});};$('edit').onclick=edit;$('exclude').onclick=guarded(async()=>{const s=selectSession();if(!s)throw Error('Choose a recording');await editAction({id:s.id,action:'exclude'});});$('cancelEdit').onclick=()=>$('editDialog').close();$('editForm').onsubmit=async e=>{e.preventDefault();try{await editAction({id:selectSession().id,label:$('editLabel').value,split:$('splitAt').value===''?null:Number($('splitAt').value)});$('editDialog').close();}catch(error){feedback(error.message,true);}};
 $('analyze').onclick=()=>{try{suggested=A.recommend(sessions);$('suggestedYellow').textContent=suggested.yellow;$('suggestedRed').textContent=suggested.red;for(const [key,val] of [['yellow',suggested.yellow],['red',suggested.red]]){$(key).value=$(key+'Range').value=val;}$('recommendationNote').textContent=[suggested.explanation,...suggested.warnings].join(' ');invalidate();renderAccuracy();updateControls();feedback(suggested.warnings.length?'Review distribution overlap warnings before relying on these thresholds.':'Recommendation generated from your recordings. Validate in another representative recording.');}catch(e){feedback(e.message,true);}};
 for(const key of ['yellow','red'])for(const suffix of ['','Range'])$(key+suffix).oninput=()=>{$(key+(suffix?'':'Range')).value=$(key+suffix).value;invalidate();renderAccuracy();updateControls();};$('restoreSuggested').onclick=()=>{if(!suggested)return feedback('Generate recommendations first.',true);$('yellow').value=$('yellowRange').value=suggested.yellow;$('red').value=$('redRange').value=suggested.red;invalidate();renderAccuracy();};$('liveTest').onclick=guarded(async()=>{if(current){if(testing)await stop();else throw Error('Stop the recording first');}else await start(true);});
 $('explain').onclick=()=>feedback('Recommendations exhaustively test integer yellow/red pairs on ready smoothed samples. Balanced accuracy gives each condition equal weight; ties favor boundaries near adjacent medians. Overlap and accuracy warnings describe limitations, not guarantees.');
 $('approve').onclick = guarded(async () => {
  if (operation || current || !suggested) throw Error('Analyze all three conditions before approving.');
  const t = thresholds();
  if (!confirm(`Approve and save shared thresholds: yellow ${t.yellow}, red ${t.red}? This does not apply production settings. Review overlap warnings and training accuracy first.`)) return;
  operation = true;
  invalidate();
  updateControls();
  try {
   const saved = await api('approve', {...t,revision,acknowledgeWarnings:true});
   if (Number($('yellow').value) !== t.yellow || Number($('red').value) !== t.red) {
    feedback('Version ' + saved.configurationVersion + ' saved on Pi. Review and approve the edited thresholds.');
    return;
   }
   approved = saved;
   $('approvalState').textContent = 'Approved version ' + approved.configurationVersion + ' saved on Pi. Production settings are unchanged.';
   await versions();
  } finally {
   operation = false;
   updateControls();
  }
 });
 $('export').onclick=guarded(async()=>{if(!approved)throw Error('Only explicitly approved Pi configurations can be exported');const config=await api('configs/'+approved.configurationVersion);const url=URL.createObjectURL(new Blob([JSON.stringify(config,null,2)],{type:'application/json'}));const anchor=node('a');anchor.href=url;anchor.download='quietspace-calibration-'+config.configurationVersion+'.json';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);});
 $('apply').onclick = guarded(async () => {
  if (!canApply()) throw Error('Approve the calibration on the paired Pi before applying it.');
  const {configurationVersion, yellowThreshold, redThreshold} = approved;
  if (!confirm(`Apply yellow ${yellowThreshold} and red ${redThreshold} to all QuietSpace rooms? This replaces the shared monitoring thresholds.`)) return;
  operation = true;
  updateControls();
  try {
   await request(relayBase + '/sessions/' + relaySession + '/apply', {
    method:'POST', headers:relayHeaders, body:JSON.stringify({version:configurationVersion})
   });
   feedback(`Yellow ${yellowThreshold} and red ${redThreshold} applied to all QuietSpace rooms.`);
  } finally {
   operation = false;
   updateControls();
  }
 });
 $('restoreVersion').onclick=guarded(async()=>{if(!$('versions').value)throw Error('Select a Pi configuration version');if(!confirm('Restore this previous approved configuration as a new saved version? Production settings remain unchanged.'))return;invalidate();approved=await api('restore',{version:$('versions').value});$('yellow').value=$('yellowRange').value=approved.yellowThreshold;$('red').value=$('redRange').value=approved.redThreshold;$('approvalState').textContent='Restored as new approved version '+approved.configurationVersion;await versions();renderAccuracy();updateControls();});
 if (azure) {
  $('apply').hidden = false;
  for (const id of ['piPicker','refreshDevices','rememberPiOption','trustedPiPicker','reconnectPi','forgetPi'])
   $(id).hidden = false;
  $('piConnectHelp').textContent = 'Start calibration on the Pi, then select the matching room and device.';
  $('refreshDevices').onclick = guarded(() => Promise.all([loadDevices(), loadTrustedDevices(), loadHistory()]));
  $('trustedPi').onchange = updateControls;
  $('reconnectPi').onclick = () => connect(true);
  $('forgetPi').onclick = guarded(async () => {
   const select = $('trustedPi');
   const deviceId = Number(select.value);
   if (operation || current || !deviceId ||
       !confirm('Forget ' + select.selectedOptions[0].textContent + ' for your Admin account? You will need a new pairing token.')) return;
   operation = true;
   updateControls();
   try {
    await request(relayBase + '/trusted-devices/' + deviceId, {method:'DELETE',headers:relayHeaders});
    if (pairedDevice === deviceId) $('disconnectPi').onclick();
    await loadTrustedDevices();
    feedback('Device forgotten. Pair manually to trust it again.');
   } finally {
    operation = false;
    updateControls();
   }
  });
  $('disconnectPi').onclick = () => {
   endRelay();
   clearInterval(poll);
   connected = false;
   clearMemory();
   setConnection('Pi disconnected',false);
  };
  if (captureMode) captureMode.onchange = () => {
   endRelay();
   clearInterval(poll);
   $('token').value = '';
   $('piConnect').hidden = laptopMode();
   connected = laptopMode();
   if (connected) {
    laptop = new LaptopCapture();
    $('microphone').replaceChildren(node('option','Default laptop microphone'));
    $('microphone').firstChild.value = '';
    setConnection('Laptop Mode · testing only',false);
   } else {
    setConnection('Pi disconnected',false);
    guarded(loadDevices)();
   }
   clearMemory();
  };
  guarded(loadDevices)();
  guarded(loadHistory)();
  guarded(loadTrustedDevices)();
 }
 window.addEventListener('resize',draw);window.addEventListener('pagehide',()=>{endRelay();finishLaptop();clearInterval(poll);if(piToken){fetch('/api/stop',{method:'POST',headers:{Authorization:'Bearer '+piToken,'Content-Type':'application/json'},body:JSON.stringify({mode:'pi'}),keepalive:true}).catch(()=>{});}sessions=[];live=[];current=suggested=approved=null;piToken='';$('token').value='';});window.addEventListener('pageshow',event=>{if(event.persisted){clearMemory();connected=laptopMode();updateControls();}});
 render();
})();
