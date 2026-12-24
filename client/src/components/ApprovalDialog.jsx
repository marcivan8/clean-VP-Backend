/**
 * ApprovalDialog - Event-Driven Approval UI Component
 * 
 * Renders a modal dialog when approval is required.
 * Triggered by APPROVAL_REQUIRED events - NEVER POLLS.
 */

import React, { useEffect, useState } from 'react';
import useDeviceType from '../hooks/useDeviceType';
import { useTranslation } from 'react-i18next';
import { useApprovalDialog } from '../hooks/useApprovalDialog.js';
import { AlertTriangle, CheckCircle, XCircle, Clock } from 'lucide-react';
import RokaMark from './Assistant/RokaMark.jsx';

/**
 * Approval Dialog Component
 * Displays when user approval is required for a job
 */
export function ApprovalDialog() {
    const { t } = useTranslation('editor');
    const [selectedStepIds, setSelectedStepIds] = useState([]);
    const {
        isOpen,
        approval,
        isProcessing,
        queueLength,
        approve,
        deny,
        title,
        description,
        actions,
        reasons,
        jobId
    } = useApprovalDialog();
    const { isMobile } = useDeviceType();

    useEffect(() => {
        setSelectedStepIds((approval?.planSteps || []).map((step) => step.id));
    }, [approval?.jobId]);

    // ROKA edit plans are approved inline in chat at every viewport size, so
    // the video stays visible. This dialog is reserved for legacy approvals
    // that do not carry a structured plan checklist.
    if (!isOpen || isMobile || Array.isArray(approval?.planSteps)) return null;

    return (
        <div className="approval-dialog-overlay">
            <div className="approval-dialog">
                {/* Header */}
                <div className="approval-dialog-header">
                    <RokaMark state="needs-you" size={25} label={t('approvalDialog.rokaNeedsApproval', 'ROKA needs your approval')} />
                    <h2>{title}</h2>
                </div>

                {/* Content */}
                <div className="approval-dialog-content">
                    <p className="approval-description">{description}</p>

                    {/* Reasons */}
                    {reasons.length > 0 && (
                        <div className="approval-reasons">
                            <h4>{t('approvalDialog.whyNeedsApproval')}</h4>
                            <ul>
                                {reasons.map((reason, i) => (
                                    <li key={i}>
                                        {typeof reason === 'string' ? reason : reason.message}
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}

                    {/* Plain language plan with per-action approval */}
                    {Array.isArray(approval?.planSteps) && approval.planSteps.length > 0 ? (
                        <div className="approval-actions-preview">
                            <h4>{t('approvalDialog.actionsToBePerformed')}</h4>
                            <div className="space-y-2">
                                {approval.planSteps.map((step) => {
                                    const checked = selectedStepIds.includes(step.id);
                                    return (
                                        <label key={step.id} className="flex items-start gap-2.5 rounded-lg p-2 cursor-pointer" style={{ background: 'rgba(255,255,255,0.035)' }}>
                                            <input
                                                type="checkbox"
                                                checked={checked}
                                                onChange={(event) => setSelectedStepIds((current) => event.target.checked
                                                    ? [...current, step.id]
                                                    : current.filter((id) => id !== step.id))}
                                                style={{ marginTop: 3, accentColor: 'var(--accent)' }}
                                                aria-label={`${step.number}. ${step.label}`}
                                            />
                                            <span className="min-w-0">
                                                <span className="font-semibold">{step.number}. {step.label}</span>
                                                {step.detail && <span className="ml-1 opacity-75">— {step.detail}</span>}
                                                {step.explanation && <span className="block mt-0.5 opacity-70">{step.explanation}</span>}
                                            </span>
                                        </label>
                                    );
                                })}
                            </div>
                        </div>
                    ) : actions && (
                        <div className="approval-actions-preview">
                            <h4>{t('approvalDialog.actionsToBePerformed')}</h4>
                            <code>{actions}</code>
                        </div>
                    )}

                    {/* Job ID */}
                    <p className="approval-job-id">{t('approvalDialog.job')}: {jobId}</p>

                    {/* Queue indicator */}
                    {queueLength > 0 && (
                        <p className="approval-queue">
                            <Clock size={14} />
                            {t('approvalDialog.morePending', { count: queueLength })}
                        </p>
                    )}
                </div>

                {/* Actions */}
                <div className="approval-dialog-actions">
                    <button
                        className="approval-btn deny"
                        onClick={() => deny('User denied')}
                        disabled={isProcessing}
                    >
                        <XCircle size={18} />
                        {t('approvalDialog.deny')}
                    </button>
                    <button
                        className="approval-btn approve"
                        onClick={() => approve(Array.isArray(approval?.planSteps) ? selectedStepIds : null)}
                        disabled={isProcessing || (Array.isArray(approval?.planSteps) && selectedStepIds.length === 0)}
                    >
                        <CheckCircle size={18} />
                        {t('approvalDialog.approve')}
                    </button>
                </div>
            </div>

            <style>{`
                .approval-dialog-overlay {
                    position: fixed;
                    top: 0;
                    left: 0;
                    right: 0;
                    bottom: 0;
                    background: rgba(0, 0, 0, 0.7);
                    backdrop-filter: blur(4px);
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    z-index: 10000;
                    animation: fadeIn 0.2s ease-out;
                }
                
                @keyframes fadeIn {
                    from { opacity: 0; }
                    to { opacity: 1; }
                }
                
                .approval-dialog {
                    background: linear-gradient(145deg, #1e1e2e, #2a2a3e);
                    border: 1px solid rgba(255, 200, 50, 0.3);
                    border-radius: 16px;
                    width: 90%;
                    max-width: 480px;
                    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.5),
                                0 0 30px rgba(255, 200, 50, 0.1);
                    animation: slideUp 0.3s ease-out;
                }
                
                @keyframes slideUp {
                    from {
                        opacity: 0;
                        transform: translateY(20px);
                    }
                    to {
                        opacity: 1;
                        transform: translateY(0);
                    }
                }
                
                .approval-dialog-header {
                    display: flex;
                    align-items: center;
                    gap: 12px;
                    padding: 20px 24px;
                    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
                }
                
                .approval-dialog-header h2 {
                    margin: 0;
                    font-size: 18px;
                    font-weight: 600;
                    color: #fff;
                }
                
                .approval-icon {
                    color: #ffc832;
                }
                
                .approval-dialog-content {
                    padding: 20px 24px;
                }
                
                .approval-description {
                    color: rgba(255, 255, 255, 0.8);
                    margin: 0 0 16px 0;
                    line-height: 1.5;
                }
                
                .approval-reasons {
                    background: rgba(255, 200, 50, 0.1);
                    border-radius: 8px;
                    padding: 12px 16px;
                    margin-bottom: 16px;
                }
                
                .approval-reasons h4 {
                    margin: 0 0 8px 0;
                    font-size: 13px;
                    font-weight: 600;
                    color: #ffc832;
                }
                
                .approval-reasons ul {
                    margin: 0;
                    padding-left: 20px;
                }
                
                .approval-reasons li {
                    color: rgba(255, 255, 255, 0.7);
                    font-size: 13px;
                    margin-bottom: 4px;
                }
                
                .approval-actions-preview {
                    margin-bottom: 16px;
                }
                
                .approval-actions-preview h4 {
                    margin: 0 0 8px 0;
                    font-size: 13px;
                    font-weight: 600;
                    color: rgba(255, 255, 255, 0.6);
                }
                
                .approval-actions-preview code {
                    display: block;
                    background: rgba(0, 0, 0, 0.3);
                    padding: 8px 12px;
                    border-radius: 6px;
                    font-size: 12px;
                    color: #82d8ff;
                }
                
                .approval-job-id {
                    font-size: 11px;
                    color: rgba(255, 255, 255, 0.4);
                    margin: 12px 0 0 0;
                }
                
                .approval-queue {
                    display: flex;
                    align-items: center;
                    gap: 6px;
                    font-size: 12px;
                    color: rgba(255, 255, 255, 0.5);
                    margin-top: 8px;
                }
                
                .approval-dialog-actions {
                    display: flex;
                    gap: 12px;
                    padding: 16px 24px 20px;
                    border-top: 1px solid rgba(255, 255, 255, 0.1);
                }
                
                .approval-btn {
                    flex: 1;
                    display: flex;
                    align-items: center;
                    justify-content: center;
                    gap: 8px;
                    padding: 12px 20px;
                    border: none;
                    border-radius: 8px;
                    font-size: 14px;
                    font-weight: 600;
                    cursor: pointer;
                    transition: all 0.2s;
                }
                
                .approval-btn:disabled {
                    opacity: 0.5;
                    cursor: not-allowed;
                }
                
                .approval-btn.deny {
                    background: rgba(255, 80, 80, 0.2);
                    color: #ff6b6b;
                    border: 1px solid rgba(255, 80, 80, 0.3);
                }
                
                .approval-btn.deny:hover:not(:disabled) {
                    background: rgba(255, 80, 80, 0.3);
                }
                
                .approval-btn.approve {
                    background: var(--ds-action-primary-bg);
                    color: var(--ds-action-primary-fg);
                    border-radius: 999px;
                    font-family: var(--f-sans);
                    font-weight: 700;
                }
                
                .approval-btn.approve:hover:not(:disabled) {
                    transform: translateY(-1px);
                    box-shadow: 0 4px 12px rgba(74, 222, 128, 0.3);
                }
            `}</style>
        </div>
    );
}

export default ApprovalDialog;
