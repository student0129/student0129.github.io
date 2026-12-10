// Promontory AI's shared payment page: the default payment link for every app on the Paddle
// account. Paddle sends people here with ?_ptxn=<transaction> (an invoice, a payment request, a
// "update your payment method" email); Paddle.js reads that and opens the checkout for it.
(function () {
    var cfg = document.currentScript.dataset;   // data-env, data-token
    var title = document.getElementById('title');
    var text = document.getElementById('text');
    var retry = document.getElementById('retry');
    var txn = new URLSearchParams(location.search).get('_ptxn');
    function say(t, p, again) { title.textContent = t; text.textContent = p; retry.hidden = !again; }

    if (!txn) {
        say('Nothing to pay here', 'This page opens payments sent to you by Promontory AI. Use the link from your invoice or email.');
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
                if (e.name === 'checkout.completed') say('Payment received', 'Thank you. A receipt is on its way to your email, and you can close this page.');
                if (e.name === 'checkout.closed' && title.textContent !== 'Payment received') say('Checkout closed', 'Nothing was charged.', true);
                if (e.name === 'checkout.error') say('Something went wrong', 'The checkout couldn’t open this payment. Try again, or reply to the email it came in.', true);
            },
        });
        // Paddle.js opens the checkout for ?_ptxn on its own once initialised.
    };
    document.head.appendChild(s);
    retry.addEventListener('click', function () {
        if (window.Paddle && Paddle.Checkout) Paddle.Checkout.open({ transactionId: txn }); else location.reload();
    });
})();
