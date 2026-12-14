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
    const connection=['-X','-w','-q','-v','ON_ERROR_STOP=1','-h',process.env.VIDYANIDHI_DB_HOST||'/var/run/postgresql',
      '-U',process.env.VIDYANIDHI_DB_USER||'vidyanidhi','-d',database];
    const encoding=execFileSync('psql',[...connection,'-Atc','SHOW server_encoding'],{encoding:'utf8'}).trim();
    if (encoding !== 'UTF8') throw Error('বিদ্যানিধির ডাটাবেজ UTF8 হতে হবে। বর্তমান এনকোডিং '+encoding+'।');
    for (const file of files) {
      execFileSync('psql',[...connection,'-f',file],{cwd:directory,stdio:['ignore','inherit','inherit']});
      console.log(file);
    }
  } catch (error) {
    console.error(error.message);
    console.error('মাইগ্রেশন থেমেছে। উপরের PostgreSQL বার্তাটি দেখুন।');
    process.exitCode=1;
  }
}
