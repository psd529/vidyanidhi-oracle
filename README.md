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
QR সিঙ্ক ব্যবহার করলে সার্ভারে `qrencode` রাখুন। NID ছবি থেকে তথ্য পড়তে `/usr/bin/tesseract` লাগবে, বাংলা ও English ভাষা প্যাকসহ (Debian/Ubuntu: `sudo apt install tesseract-ocr tesseract-ocr-ben`)। tesseract না থাকলে অ্যাপ খালি ফর্ম না দেখিয়ে স্পষ্ট error দেখাবে, তখন হাতে তথ্য লিখতে হবে। লোকাল কনফিগারেশন হিসেবে `.env.example` দেখুন।
PostgreSQL-এর peer authentication বা মালিক ছাড়া অন্য কেউ পড়তে পারে না এমন `PGPASSFILE` ব্যবহার করুন।

1. নতুন রিলিজের সোর্স, `src/` এবং `assets/` একই ডিরেক্টরিতে রাখুন।
2. বিদ্যমান ডাটাবেজের ব্যাকআপ নিন। প্রয়োজন হলে নতুন খালি ডাটাবেজ প্রশাসকের মাধ্যমে তৈরি করুন।
3. সঠিক ডাটাবেজে মাইগ্রেশন চালান। ব্যর্থ হলে অ্যাপ চালু করার আগে ত্রুটি সমাধান করুন।
4. অ্যাপ চালুর পর `/healthz` ও লগইন যাচাই করুন।

```sh
export VIDYANIDHI_DB_NAME=vidyanidhi
export VIDYANIDHI_DB_USER=vidyanidhi
export VIDYANIDHI_DB_HOST=/var/run/postgresql
export VIDYANIDHI_PUBLIC_ORIGIN=https://your-domain.example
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
লগইন সীমা আলাদা থাকে। `VIDYANIDHI_PUBLIC_ORIGIN`-এ সাইটের পূর্ণ HTTPS ঠিকানা দিন। এটি বাধ্যতামূলক: না দিলে বা HTTPS না হলে অ্যাপ চালুর সময়ই error দিয়ে থামবে, QR কোড ভুল ঠিকানায় যাবে না।

একই ডাটাবেজ ব্যবহারকারী ও পরিবেশ দিয়ে দৈনিক টাইমার বা cron-এ `bash /opt/vidyanidhi/scripts/backup.sh /var/backups/vidyanidhi` চালান।
স্ক্রিপ্ট ব্যাকআপের সূচি পড়তে পারলে তবেই চূড়ান্ত ফাইল রাখে। আলাদা সুরক্ষিত গন্তব্যে কপি ও পুনরুদ্ধারের পরীক্ষা আপনার ব্যাকআপ পরিচালনার অংশ।

## পরীক্ষা

```sh
npm run check
npm test
npm ci
npx playwright install --with-deps chromium
VIDYANIDHI_BROWSER_TEST=1 npm test
```

আগে থেকে ইনস্টল করা Chrome ব্যবহার করতে `VIDYANIDHI_CHROME`-এ তার পথ দিন। ডাটাবেজ টেস্টের জন্য
`vidyanidhi_test_` দিয়ে শুরু হওয়া নামে সম্পূর্ণ খালি, অস্থায়ী ডাটাবেজ দিন। টেস্ট মাইগ্রেশন ও নমুনা ডেটা
তৈরি করে। শেষ হলে ওই অস্থায়ী ডাটাবেজ সরিয়ে দিন। টাইপ করা তথ্য ধরে রাখার টেস্টে নমুনা ফর্ম চলে।

```sh
VIDYANIDHI_TEST_DB=vidyanidhi_test_review node --test test/database.test.mjs
```

## সার্টিফিকেট মেয়াদ যাচাই (B7)

`VIDYANIDHI_PUBLIC_ORIGIN=https://host scripts/check-certificate.sh 14` — মেয়াদ ১৪ দিনের কম থাকলে সতর্ক করে থামবে। Live সার্ভারে renewal automation (certbot/systemd timer) আছে কিনা আলাদা করে যাচাই করুন; এই script শুধু মেয়াদ দেখায়, renew করে না।
