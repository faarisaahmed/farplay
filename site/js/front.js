// Front page: the copy button for the install command.
const $ = id => document.getElementById(id);

$('copyCmd')?.addEventListener('click', async () => {
  const text = $('installCmd').textContent;
  try {
    await navigator.clipboard.writeText(text);
    $('copyStatus').textContent = 'Copied. Paste it into Terminal and press Return.';
    $('copyCmd').textContent = 'Copied';
    setTimeout(() => { $('copyCmd').textContent = 'Copy'; }, 2500);
  } catch {
    const r = document.createRange();
    r.selectNodeContents($('installCmd'));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    $('copyStatus').textContent = 'Selected: press ⌘C to copy it.';
  }
});
