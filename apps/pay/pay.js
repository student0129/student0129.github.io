// Promontory AI's shared payment page (apps.promontoryai.com/pay): the default payment link for
// every app on the Paddle account. The apps send people here in a new tab with ?_ptxn=<transaction>
// for a checkout their server made, and so do Paddle's emails (an invoice, a payment request, an
// "update your payment method" email); Paddle.js reads it and opens the checkout.
(function () {
    var cfg = document.currentScript.dataset;   // data-env, data-token
    var title = document.getElementById('title');
    var text = document.getElementById('text');
    var retry = document.getElementById('retry');
    var txn = new URLSearchParams(location.search).get('_ptxn');
    function say(t, p, again) { title.textContent = t; text.textContent = p; retry.hidden = !again; }

    if (!txn) {
        say('Nothing to pay here', 'This page opens payments for Promontory AI’s products. Start from the billing page in the app, or use the link in your email.');
        return;
    }
    var s = document.createElement('script');
    s.src = 'https://cdn.paddle.com/paddle/v2/paddle.js';
    s.onerror = function () { say('Checkout didn’t load', 'Check your connection, or turn off anything blocking scripts on this page, then try again.', true); };
    s.onload = function () {
        if (cfg.env === 'sandbox') Paddle.Environment.set('sandbox');
        Paddle.Initialize({
            token: cfg.token,
            eventCallback: function (e) {
                if (e.name === 'checkout.loaded') say('Complete your payment', 'The secure checkout is open.');
                if (e.name === 'checkout.completed') say('Payment received', 'Thank you. A receipt is on its way to your email. You can close this tab: the app updates by itself in a moment.');
                if (e.name === 'checkout.closed' && title.textContent !== 'Payment received') say('Checkout closed', 'Nothing was charged.', true);
                if (e.name === 'checkout.error') say('Something went wrong', 'The checkout couldn’t open this payment. Try again, or start again from the app. Billing questions: accounts@promontoryai.com.', true);
            },
        });
        // Paddle.js opens the checkout for ?_ptxn on its own once initialised.
    };
    document.head.appendChild(s);
    retry.addEventListener('click', function () {
        if (window.Paddle && Paddle.Checkout) Paddle.Checkout.open({ transactionId: txn }); else location.reload();
    });
})();
