import subprocess, tempfile, os, time, socket, json
from pathlib import Path
build=tempfile.TemporaryDirectory(prefix='jukebox-capture-build-')
probe=build.name+'/probe'
subprocess.run(['c++','-include','unistd.h',str(Path(__file__).with_name('capture-probe.cpp')),'-lpulse','-o',probe],check=True)
name='jukebox_acceptance_' +str(os.getpid())
module=subprocess.check_output(['pactl','load-module','module-null-sink','sink_name='+name],text=True).strip()
children=[]
try:
 with tempfile.TemporaryDirectory(prefix='capture-test-') as tmp:
  def player(hz,key):
   sock=tmp+'/'+key
   p=subprocess.Popen(['mpv','--no-config','--no-video','--ao=pulse','--audio-device=pulse/'+name,'--input-ipc-server='+sock,'--idle=yes','av://lavfi:sine=frequency='+str(hz)],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL);children.append(p);return p,sock
  target,ipc=player(440,'selected');other,_=player(880,'other');time.sleep(1)
  def observe(player):
   child=subprocess.Popen([probe,str(player.pid)],stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True)
   children.append(child)
   return child
  capture=observe(target)
  control=observe(other)
  def pause(value):
   with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(3)
    s.connect(ipc)
    s.sendall((json.dumps({'command':['set_property','pause',value],'request_id':1})+'\n').encode())
    with s.makefile() as stream:
     deadline=time.monotonic()+3
     for line in stream:
      if time.monotonic()>deadline:break
      response=json.loads(line)
      if response.get('request_id')==1:
       if response.get('error')!='success':raise RuntimeError(response)
       return
    raise RuntimeError('Missing pause reply')
  time.sleep(3);pause(True);time.sleep(4);pause(False)
  def levels(child):
   out,err=child.communicate(timeout=15)
   if child.returncode:raise RuntimeError(err)
   return {int(r[0]):float(r[2]) for r in (line.split() for line in out.splitlines())}
  samples=levels(capture)
  unrelated=levels(control)
  assert samples[2]>.001 and samples[5]<.00001 and samples[6]<.00001 and samples[9]>.001,samples
  assert unrelated[5]>.001 and unrelated[6]>.001,unrelated
  print('PASS: selected mpv signal; silence while selected paused despite unrelated tone; recovery after resume')
finally:
 for p in children:
  if p.poll() is None:p.terminate()
 for p in children:
  try:p.wait(timeout=5)
  except subprocess.TimeoutExpired:p.kill();p.wait()
 subprocess.run(['pactl','unload-module',module],check=True)

build.cleanup()
