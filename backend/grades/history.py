from .models import GradeChange


def score_values(score):
    if score is None:
        return {}
    return {
        'score': str(score.raw_score) if score.raw_score is not None else None,
        'status': score.status,
        'origin': score.origin,
        'remarks': score.remarks,
        'reason': score.override_reason,
    }


def score_change(actor, item, student_id, action, before, after):
    return GradeChange(
        schedule_id=item.schedule_id, actor=actor, student_id=student_id,
        item_id=item.id, action=action, before=before, after=after,
    )
