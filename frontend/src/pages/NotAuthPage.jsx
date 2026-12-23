import { useLocation, useNavigate } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import LanguageSelector from '../components/LanguageSelector.jsx'
import './NotAuthPage.css'

function NotAuthPage() {
    const { t } = useTranslation()
    const { state } = useLocation()
    const navigate = useNavigate()
    const { formData = {}, errorMessage = t('Authorization failed.') } = state || {}

    return (
        <div className="not-auth-page">
            <div className="not-auth-container">
                <LanguageSelector />
                <h1>{t("Couldn't authorize your credentials")}</h1>
                <p className="message" role="alert">{errorMessage}</p>
                <button
                    type="button"
                    className="not-auth-back"
                    onClick={() => navigate('/login', { replace: true, state: { formData: { ...formData, password: '' } } })}
                >
                    {t('Back to Login')}
                </button>
            </div>
        </div>
    )
}

export default NotAuthPage
