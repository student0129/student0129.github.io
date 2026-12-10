// Payments moved to apps.promontoryai.com, the site Paddle approved for checkout. This page
// forwards any old link (Paddle emails carry ?_ptxn=…) to the same path there, keeping the query.
location.replace('https://apps.promontoryai.com' + location.pathname + location.search + location.hash);
