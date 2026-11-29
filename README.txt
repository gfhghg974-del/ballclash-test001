BALL CLASH SERVER FOR CLOUDFLARE
================================

What you need (one time):
  - A free Cloudflare account (cloudflare.com, "Sign up").
  - Node.js on your computer (you already set it up with fnm).

Steps (Windows PowerShell):

  1. Unzip this folder somewhere, for example your Desktop.

  2. Open PowerShell in the folder:
       cd $HOME\Desktop\ballclash-cloudflare
     (If "node" is "not recognized", first run:
       fnm env --use-on-cd --shell powershell | Out-String | Invoke-Expression )

  3. Sign in to Cloudflare (a browser window opens, click "Allow"):
       npx wrangler login
     If it asks "Ok to proceed? (y)", type y and press Enter.

  4. Put the server online:
       npx wrangler deploy

  5. At the end it prints an address like:
       https://ballclash.YOUR-NAME.workers.dev
     Open it in a browser. It should say "Ball Clash server is running."
     Then send that address to Claude so the game can be switched over.

To update the server later: replace the files and run step 4 again.

Free plan limits: 100,000 requests per day (game messages count 20 per request),
reset every day at 8:00 China time. If the limit is reached, the game says the
server is down and uses the old backup servers until the next day, so nothing breaks.
