import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

const database=process.env.VIDYANIDHI_DB_NAME;
if (!database) {
  console.error('স্পষ্টভাবে VIDYANIDHI_DB_NAME সেট করুন।');
  process.exitCode=2;
} else {
  const directory=new URL('../db/migrations/', import.meta.url);
  const files=readdirSync(directory).filter(name=>/^\d{3}_.+\.sql$/.test(name)).sort();
  try {
    for(const file of files) {
      execFileSync('psql',['-X','-w','-q','-v','ON_ERROR_STOP=1','-h',process.env.VIDYANIDHI_DB_HOST||'/var/run/postgresql',
        '-U',process.env.VIDYANIDHI_DB_USER||'vidyanidhi','-d',database,'-f',file],
      {cwd:directory,stdio:['ignore','inherit','inherit']});
      console.log(file);
    }
  } catch {
    console.error('মাইগ্রেশন থেমেছে। উপরের PostgreSQL বার্তাটি দেখুন।');
    process.exitCode=1;
  }
}
