import React, { useState } from 'react';
import { FontAwesomeIcon } from '@fortawesome/react-fontawesome';
import {
  faEye,
  faEyeSlash,
} from '@fortawesome/pro-regular-svg-icons';

export default function PasswordField({ label, value, hasPassword, onChange }) {
  
    const [show, setShow] = useState(false);

    // Once the field is emptied, the next password typed starts hidden again
    if (!value && show) setShow(false);

  return (
    <div className="form-group">
      <label htmlFor="password">{label}</label>
      <div className="input-with-icon">
        <input
          type={show ? 'text' : 'password'}
          id="password"
          value={value ?? ''}
          placeholder={hasPassword ? '••••••••' : ''}
          autoComplete="new-password"
          onChange={(e) => onChange(e.target.value)}
        />
        {value && (
          <button
            type="button"
            className="icon-btn-toggle"
            onClick={() => setShow((s) => !s)}
            aria-label="Toggle password visibility"
          >
            <FontAwesomeIcon icon={show ? faEye : faEyeSlash} />
          </button>
        )}
      </div>
    </div>
  );
}