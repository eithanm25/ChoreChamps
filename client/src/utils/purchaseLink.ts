import api from '../services/api';

/**
 * Opens a reward's purchase link (parents only) in a new tab. The tab is
 * opened right away, inside the click, and pointed at the link once the
 * server returns it — opening it only after the request finishes would be
 * blocked as a pop-up by most browsers. Throws (after closing the blank tab)
 * if the link can't be fetched, so the caller can show the error.
 */
export async function openPurchaseLink(rewardId: string): Promise<void> {
  const tab = window.open('', '_blank');
  try {
    const { data } = await api.post<{ url: string }>(`/api/store/rewards/${rewardId}/purchase-link`);
    if (tab) {
      tab.opener = null;
      tab.location.href = data.url;
    } else {
      window.location.href = data.url;
    }
  } catch (err) {
    tab?.close();
    throw err;
  }
}
