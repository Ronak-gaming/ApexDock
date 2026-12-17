const fs=require('node:fs'),crypto=require('node:crypto'),exec=require('node:child_process').execFileSync;
const files=['engine.js','vps.js','stage.js','stage.html'];
const buf=exec('tar',['-czf','-',...files]);
const hash=crypto.createHash('sha256').update(buf).digest('hex');
const script=fs.readFileSync('docker-upgrade.bash','utf8').replaceAll('\r','').trimEnd().replace('@SHA@',hash)+'\n'+buf.toString('base64').match(/.{1,76}/g).join('\n')+'\n';
fs.writeFileSync('upgrade-docker.sh',script);
const payload=Buffer.from(fs.readFileSync('upgrade-docker.sh','utf8').split('\n__DATA__\n')[1],'base64');
if(!payload.equals(buf))throw Error('digest');
for(const file of files)if(!exec('tar',['-xOzf','-',file],{input:payload}).equals(fs.readFileSync(file)))throw Error(file);
console.log('Verified payload',hash)
