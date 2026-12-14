# বিদ্যানিধি

সমিতি পরিচালনার বাংলা সফটওয়্যার। উন্নয়ন চলবে অনুমোদিত Master Blueprint V3.0 — Oracle Edition অনুযায়ী।

## প্রকল্পের ভিত্তি

- এই Private রিপোজিটরিতে নতুন অ্যাপের কোড থাকবে। পুরোনো অ্যাপ ও ডেটা শুধু রেফারেন্স হিসেবে ব্যবহার করা হবে।
- ডেপ্লয়মেন্টের পথ GitHub থেকে Oracle Cloud Always Free। ডাটাবেজ PostgreSQL।
- বিদ্যানিধির VM-এ অ্যাপের ডিরেক্টরি, স্থানীয় PostgreSQL ও প্রাথমিক ব্যাকআপ যাচাই করা হয়েছে।
- সোর্স কোড, ডাটাবেজ মাইগ্রেশন, ডেপ্লয়মেন্ট এবং VM-এর বাইরের ব্যাকআপ পরবর্তী কাজ।

## নিরাপত্তা

পাসওয়ার্ড, টোকেন, SSH private key, `.env` ফাইল এবং সদস্যদের তথ্য বা ডাটাবেজ ডাম্প Git-এ কমিট করবেন না।

## সেটআপ ও ডেপ্লয়

Node.js 22 বা তার পরের সংস্করণ এবং PostgreSQL-এর `psql`, `pg_dump`, `pg_restore` দরকার।
QR সিঙ্ক ব্যবহার করলে সার্ভারে `qrencode` রাখুন। লোকাল কনফিগারেশন হিসেবে `.env.example` দেখুন।
PostgreSQL-এর peer authentication বা মালিক ছাড়া অন্য কেউ পড়তে পারে না এমন `PGPASSFILE` ব্যবহার করুন।

1. নতুন রিলিজের সোর্স, `src/` এবং `assets/` একই ডিরেক্টরিতে রাখুন।
2. বিদ্যমান ডাটাবেজের ব্যাকআপ নিন। প্রয়োজন হলে নতুন খালি ডাটাবেজ প্রশাসকের মাধ্যমে UTF8 এনকোডিংয়ে (যেমন createdb -E UTF8 -T template0 vidyanidhi) তৈরি করুন।
3. সঠিক ডাটাবেজে মাইগ্রেশন চালান। ব্যর্থ হলে অ্যাপ চালু করার আগে ত্রুটি সমাধান করুন।
4. অ্যাপ চালুর পর `/healthz` ও লগইন যাচাই করুন।

```sh
export VIDYANIDHI_DB_NAME=vidyanidhi
export VIDYANIDHI_DB_USER=vidyanidhi
export VIDYANIDHI_DB_HOST=/var/run/postgresql
bash scripts/backup.sh /var/backups/vidyanidhi
npm run migrate
npm start
```

systemd-এ অপ্রিভিলেজড `vidyanidhi` ব্যবহারকারী, রিলিজের `WorkingDirectory`, বন্ধ-অনুমতির `EnvironmentFile` এবং
`ExecStart=/usr/bin/node /opt/vidyanidhi/server.mjs` ব্যবহার করুন। Node শুধু `127.0.0.1:3100`-এ শোনে।
TLS চালু থাকা nginx সাইটের `location /`-এ নিচের সেটিং রাখুন।

```nginx
location / {
    proxy_pass http://127.0.0.1:3100;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

প্রক্সি নিজে `X-Real-IP` লিখলে অ্যাপের পরিবেশে `VIDYANIDHI_TRUST_LOCAL_PROXY=1` দিন। এতে আলাদা ক্লায়েন্টের
লগইন সীমা আলাদা থাকে। `VIDYANIDHI_PUBLIC_ORIGIN`-এ সাইটের পূর্ণ HTTPS ঠিকানা দিন।

QR চালাতে HTTPS origin ছাড়াও সার্ভারে `qrencode` লাগবে। NID-এর ছবি থেকে লেখা পড়তে
`tesseract` ও বাংলা-ইংরেজি ভাষার ডেটা লাগবে। অ্যাপ রিস্টার্টের সময় চলমান QR সিঙ্কের
জন্য নতুন স্ক্যান করতে হবে। ভিন্ন ব্রাউজার প্রোফাইলে কর্মকর্তাদের সেশন আলাদা থাকে।

অ্যাপ প্রতি ঘণ্টায় মেয়াদ পেরোনো সেশন সরায়। দ্রুত বরাদ্দ ফেরানোর তথ্য ও অস্থায়ী পাসওয়ার্ড বদলের
চেষ্টার গণনা অ্যাপের মেমরিতে থাকে এবং রিস্টার্টে মুছে যায়। TLS প্রক্সির HTTPS সার্ভার ব্লকে
`Strict-Transport-Security` হেডার কনফিগার করুন। IP সার্টিফিকেট স্বল্পমেয়াদি হলে সার্টিফিকেট
নবায়ন ব্যর্থতা ও মেয়াদ শেষের আগের সতর্কতা অপারেশনস পর্যবেক্ষণে রাখুন।

একই ডাটাবেজ ব্যবহারকারী ও পরিবেশ দিয়ে দৈনিক টাইমার বা cron-এ `bash /opt/vidyanidhi/scripts/backup.sh /var/backups/vidyanidhi` চালান।
স্ক্রিপ্ট ব্যাকআপের সূচি পড়তে পারলে তবেই চূড়ান্ত ফাইল রাখে। আলাদা সুরক্ষিত গন্তব্যে কপি ও পুনরুদ্ধারের পরীক্ষা আপনার ব্যাকআপ পরিচালনার অংশ।

## পরীক্ষা

```sh
npm run check
npm test
npm ci
npx playwright install chromium
VIDYANIDHI_BROWSER_TEST=1 npm test
```

আগে থেকে ইনস্টল করা Chrome ব্যবহার করতে `VIDYANIDHI_CHROME`-এ তার পথ দিন। ডাটাবেজ টেস্টের জন্য
`vidyanidhi_test_` দিয়ে শুরু হওয়া নামে সম্পূর্ণ খালি, অস্থায়ী ডাটাবেজ দিন। টেস্ট মাইগ্রেশন ও নমুনা ডেটা
তৈরি করে। শেষ হলে ওই অস্থায়ী ডাটাবেজ সরিয়ে দিন। টাইপ করা তথ্য ধরে রাখার টেস্টে নমুনা ফর্ম চলে।

```sh
VIDYANIDHI_TEST_DB=vidyanidhi_test_review node --test test/database.test.mjs
```
