import os,sys,json,base64,stat
p=json.load(sys.stdin)
parts=p.get("path","").split("/") if p.get("path") else []
assert len(parts)<32 and all(x not in (".","..","") and len(x)<=255 for x in parts)
fd=os.open("/home/tenant",os.O_DIRECTORY|os.O_NOFOLLOW)
def walk(part):
    return os.open(part,os.O_NOFOLLOW|os.O_DIRECTORY,dir_fd=fd)
a=p["action"]
for part in (parts if a=="list" else parts[:-1]):
    fd=walk(part)
if a=="list":
    result=[]
    for name in sorted(os.listdir(fd))[:1000]:
        s=os.stat(name,dir_fd=fd,follow_symlinks=False)
        result.append(dict(name=name,size=s.st_size,dir=stat.S_ISDIR(s.st_mode)))
    print(json.dumps(dict(files=result)))
else:
    name=parts[-1]
    if a=="mkdir": os.mkdir(name,dir_fd=fd)
    elif a=="remove":
        try: os.unlink(name,dir_fd=fd)
        except IsADirectoryError: os.rmdir(name,dir_fd=fd)
    elif a=="rename":
        new=p["new"]
        assert new not in ("",".","..") and "/" not in new
        os.stat(name,dir_fd=fd,follow_symlinks=False)
        os.rename(name,new,src_dir_fd=fd,dst_dir_fd=fd)
    elif a=="upload":
        tmp=".upload-"+os.urandom(16).hex()
        with os.fdopen(os.open(tmp,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600,dir_fd=fd),"wb") as f:
            f.write(base64.b64decode(p["data"],validate=True))
        os.replace(tmp,name,src_dir_fd=fd,dst_dir_fd=fd)
    elif a=="download":
        with os.fdopen(os.open(name,os.O_NOFOLLOW|os.O_NONBLOCK|os.O_RDONLY,dir_fd=fd),"rb") as f:
            assert stat.S_ISREG(os.fstat(f.fileno()).st_mode) and os.fstat(f.fileno()).st_size<=8388608
            print(json.dumps(dict(data=base64.b64encode(f.read(8388608)).decode())))
        sys.exit()
    else: raise ValueError()
    print("{}")
