const ConstructionApi = {
  async request(path, options = {}) {
    const requestOptions = {
      method: options.method || 'GET',
      credentials: 'same-origin',
      headers: { Accept: 'application/json' }
    };

    if (options.body !== undefined) {
      requestOptions.headers['Content-Type'] = 'application/json';
      requestOptions.body = JSON.stringify(options.body);
    }

    const response = await fetch(`/api/${path}`, requestOptions);
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      throw new Error(result.error || `Request failed (${response.status}).`);
    }
    return result;
  },

  async submitForm(form, path, body) {
    const button = form.querySelector('[data-fs-submit-btn]') || form.querySelector('button[type="submit"]');
    const successBox = form.querySelector('[data-fs-success]')
      || form.parentElement.querySelector('[data-fs-success]');
    const errorBox = form.querySelector('[data-fs-error="form"]')
      || form.querySelector('[data-fs-error=""]')
      || form.parentElement.querySelector('[data-fs-error="form"]')
      || form.parentElement.querySelector('[data-fs-error=""]');
    const originalText = button ? button.innerHTML : '';

    if (successBox) successBox.style.display = 'none';
    if (errorBox) {
      errorBox.textContent = '';
      errorBox.style.display = 'none';
    }
    if (button) {
      button.disabled = true;
      button.innerHTML = '<span class="fs-spinner"></span><span>Saving securely...</span>';
    }

    try {
      const data = await this.request(path, { method: 'POST', body });
      if (successBox) {
        successBox.textContent = 'Your request was saved securely.';
        successBox.style.display = 'block';
      }
      return { success: true, data };
    } catch (error) {
      if (errorBox) {
        errorBox.textContent = error.message;
        errorBox.style.display = 'block';
      }
      return { success: false, error: error.message };
    } finally {
      if (button) {
        button.disabled = false;
        button.innerHTML = originalText;
      }
    }
  }
};

window.ConstructionApi = ConstructionApi;
