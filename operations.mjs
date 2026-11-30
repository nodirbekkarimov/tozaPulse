import {randomBytes} from 'node:crypto';
export function meters(a,b){
  const rad=Math.PI/180;
  const h=Math.sin((b.lat-a.lat)*rad/2)**2+Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin((b.lng-a.lng)*rad/2)**2;
  return 12742000*Math.asin(Math.sqrt(Math.min(1,h)));
}

export function initOperations(db){
  db.exec(`CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,crew TEXT NOT NULL DEFAULT '',proof BLOB,mime TEXT,closed TEXT);
    CREATE TABLE IF NOT EXISTS merged(child TEXT PRIMARY KEY,parent TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS crew_links(id TEXT PRIMARY KEY, token TEXT UNIQUE NOT NULL);
    CREATE TABLE IF NOT EXISTS pilots(id INTEGER PRIMARY KEY,day TEXT NOT NULL,baseline REAL NOT NULL,actual REAL NOT NULL,stops INTEGER NOT NULL,base_time REAL NOT NULL,actual_time REAL NOT NULL)`);
}

export function normalizeReport(row){
  return {
    ...row,
    consent: row.consent === 2,
    crewToken: row.status === 'reviewed' ? (row.crewToken ?? null) : null,
    crew: row.crew ?? '',
    closed: row.closed ?? null,
  };
}

export function decorate(db,row){
  const job=db.prepare('SELECT crew, closed FROM jobs WHERE id=?').get(row.id);
  const link=db.prepare('SELECT token FROM crew_links WHERE id=?').get(row.id);
  return normalizeReport({
    ...row,
    crewToken: link?.token ?? null,
    crew: job?.crew ?? '',
    closed: job?.closed ?? null,
  });
}

export function operations({db,path,method,readJson,req,res,send,readPhoto,requireValue,RequestError,getReport}){
  const fail=message=>{throw new RequestError(409,message);};
  if(path==='/api/pilots'){
    if(method==='GET')return send(res,200,db.prepare('SELECT * FROM pilots ORDER BY id DESC').all());
    if(method!=='POST')throw new RequestError(405,'So‘rov usuli qo‘llab-quvvatlanmaydi.',{Allow:'GET, POST'});
  }
  return run();
  async function run(){
    if(path==='/api/pilots'&&method==='POST'){
      const d=await readJson(req);
      requireValue(/^\d{4}-\d{2}-\d{2}$/.test(d.day)&&[d.baseline,d.actual,d.base_time,d.actual_time].every(n=>Number.isFinite(n)&&n>0)&&Number.isInteger(d.stops)&&d.stops>0,'Pilot o‘lchovlarini tekshiring.');
      db.prepare('INSERT INTO pilots(day,baseline,actual,stops,base_time,actual_time) VALUES(?,?,?,?,?,?)').run(d.day,d.baseline,d.actual,d.stops,d.base_time,d.actual_time);
      return send(res,201,{saved:true});
    }
    const [,id,action]=path.match(/^\/api\/jobs\/([a-f0-9-]{36})\/(assign|finish|proof|merge)$/)??[];
    if(!id)throw new RequestError(404,'Topilmadi.');
    if(action==='proof'&&method==='GET'){
      const job=db.prepare('SELECT proof,mime FROM jobs WHERE id=? AND proof IS NOT NULL').get(id);
      if(!job)throw new RequestError(404,'Dalil topilmadi.');
      res.writeHead(200,{'Content-Type':job.mime});return res.end(job.proof);
    }
    requireValue(method==='POST','Amal uchun POST kerak.');
    const d=await readJson(req);
    const current=getReport.get(id);
    if(!current||db.prepare('SELECT 1 FROM merged WHERE child=?').get(id))fail('Murojaat faol emas.');
    if(current.version!==d.version)fail('Murojaat o‘zgardi. Yangilang.');
    const now=new Date().toISOString();
    db.exec('BEGIN IMMEDIATE');
    try{
      if(action==='assign'){
        requireValue(current.status==='reviewed'&&typeof d.crew==='string'&&d.crew.trim().length>1&&d.crew.length<=80,'Tasdiqlangan murojaat va brigada nomi kerak.');
        db.prepare('INSERT INTO jobs(id,crew) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET crew=excluded.crew').run(id,d.crew.trim());
        db.prepare('INSERT INTO crew_links(id,token) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET token=excluded.token').run(id,randomBytes(32).toString('hex'));
      }else if(action==='finish'){
        const job=db.prepare('SELECT crew FROM jobs WHERE id=?').get(id);
        if(!job?.crew||current.status!=='reviewed')fail('Avval brigada biriktiring.');
        const p=readPhoto(d.photo);
        db.prepare('UPDATE jobs SET proof=?,mime=?,closed=? WHERE id=?').run(p.bytes,p.mime,now,id);
        db.prepare("UPDATE reports SET status='resolved' WHERE id=?").run(id);
      }else if(action==='merge'){
        const target=getReport.get(d.target??'');
        if(!target||id===target.id||current.status!=='new'||target.status==='resolved'||db.prepare('SELECT 1 FROM merged WHERE child=?').get(target.id))fail('Birlashtirish mumkin emas.');
        requireValue(current.lat!==null&&target.lat!==null&&meters(current,target)<=100&&Math.abs(Date.parse(current.created)-Date.parse(target.created))<=86400000,'Joy yoki vaqt mos kelmaydi.');
        db.prepare('INSERT INTO merged(child,parent) VALUES(?,?)').run(id,target.id);
        db.prepare('UPDATE merged SET parent=? WHERE parent=?').run(target.id,id);
        db.prepare('UPDATE reports SET reports=reports+?,updated=?,version=version+1 WHERE id=?').run(current.reports,now,target.id);
      }else throw new RequestError(404,'Amal topilmadi.');
      db.prepare('UPDATE reports SET updated=?,version=version+1 WHERE id=?').run(now,id);
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e;}
    return send(res,200,{saved:true});
  }
}
