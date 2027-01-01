"""Retain seven local, checked SQLite restore points. No network activity."""
import datetime, os, pathlib, sqlite3
os.umask(0o077)
root=pathlib.Path('/var/lib/ta66web')
dest=root/'backups'
dest.mkdir(exist_ok=True)
stamp=datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%SZ')
for name in ('control','stats'):
    source=root/(name+'.db')
    temp=dest/(name+'.pending')
    with sqlite3.connect(source.as_uri()+'?mode=ro',uri=True) as db,sqlite3.connect(temp) as copy:
        db.backup(copy,pages=256)
        assert copy.execute('PRAGMA quick_check').fetchone()==('ok',)
        if name=='control':
            assert copy.execute("select value from control_meta where name='policy_revision'").fetchone()[0]>0
        else:
            copy.execute("select hour from metrics limit 1").fetchone()
        copy.execute("pragma journal_mode=DELETE")
    copy.close()
    temp.replace(dest/(name+'-'+stamp+'.db'))
    for old in sorted(dest.glob(name+'-*.db'))[:-7]:
        old.unlink()
