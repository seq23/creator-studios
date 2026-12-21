---
title: "Connect your own storage (free Backblaze B2)"
group: everyday
screen: settings
last_checked: 2026-12-21
keywords: storage, own storage, my own storage, backblaze, b2, cloudflare, r2, bucket, connect storage, move my files, s3, full, no storage, can't upload, upload refused, keep originals, 10 gb
---

Your studio keeps your files in storage you own, and every studio connects its own. Until yours is connected, new uploads, new clips and cuts, voice overs, photo posts and anything else that makes a file wait, and say so. Files you already have keep opening. Backblaze B2 is free up to 10 GB and asks for no card.

## Open Settings → Storage

![Step 1](/help/screenshots/own-storage-1.png)
<!-- route: /settings#storage -->
<!-- target: #storage .storage-head -->

The Storage meter says whether storage is connected and how full it is. **Connect your own storage** is just below it.

## Make a free Backblaze bucket

![Step 2](/help/screenshots/own-storage-2.png)
<!-- route: /settings#own-storage -->
<!-- target: .own-storage details summary -->

Open **Connect free Backblaze B2, step by step** and follow it on your phone: sign up with your email (no card), tick **B2 Cloud Storage** under Enabled Products, then **Create a Bucket** and leave it **Private**. Copy the **Endpoint** shown on the bucket.

## Make a key for that bucket

![Step 3](/help/screenshots/own-storage-3.png)
<!-- route: /settings#own-storage -->
<!-- click: .own-storage details summary -->
<!-- target: .own-storage details ol -->

In Backblaze open **Application Keys**, **Add a New Application Key**, choose your bucket only, pick **Read and Write** and create it. Copy the **keyID** and the **applicationKey** before you leave the page: Backblaze shows the applicationKey once.

## Paste, Test connection, Save

![Step 4](/help/screenshots/own-storage-4.png)
<!-- route: /settings#own-storage -->
<!-- target: .own-storage form.setup-form -->

Tap **Add my own storage** if the boxes are not open yet. Paste the Endpoint, bucket name, keyID and applicationKey, then **Test connection**: the studio writes a small test file, reads it back and deletes it, and says what to fix if it cannot. Then **Save**. New uploads, clips and voice overs go to your bucket from then on.

**Move the files you had before.** If files from before are still on the old storage, **Move my files** appears under the storage box. It copies each one to your storage, reads it back to check it matches, and shows how many are done. Nothing is deleted from the old storage, and the studio carries on with it by itself each day. If a file cannot be copied, it says so and **Try again** is there.

## Did this work?

If not, tap **No** below and we'll open the matching fix-it guide or email your helper.
