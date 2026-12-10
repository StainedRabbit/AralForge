from decimal import Decimal

from rest_framework import serializers


def validate_grade_score(value, maximum):
    return serializers.DecimalField(
        max_digits=7, decimal_places=2, min_value=Decimal('0'), max_value=maximum,
    ).run_validation(value)


def validate_score_reason(value, *, maximum=160):
    reason = str(value or '').strip()
    if not reason:
        raise serializers.ValidationError('Enter a reason for this score change.')
    if len(reason) > maximum:
        raise serializers.ValidationError(f'Use at most {maximum} characters.')
    return reason
